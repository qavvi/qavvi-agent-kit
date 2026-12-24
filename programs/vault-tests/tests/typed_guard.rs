//! Independent Rust check of the CLI's public bilateral purchase fixture.
//! Both ML-DSA-44 signers approve the same message, each with their own
//! address as FIPS 204 context. The second test runs just the decoded
//! instructions in an isolated VM. No validator accepts a v2 packet here.
use base64::{engine::general_purpose::STANDARD, Engine};
use mollusk_svm::{
    file::load_program_elf,
    program::{create_program_account_loader_v3, keyed_account_for_system_program, loader_keys},
    result::types::{TransactionProgramResult, TransactionResult},
    Mollusk,
};
use mollusk_svm_programs_token::{token, token2022};
use serde_json::{json, Value};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_ml_dsa::ml_dsa_44::{Signature, VerifyingKey};
use solana_program_error::ProgramError;
use solana_program_pack::Pack;
use solana_sha256_hasher::hash;
use spl_token_interface::state::{Account as TokenAccount, AccountState, Mint};
use std::{env, fmt::Write, fs, path::PathBuf, process::Command};

const PROGRAM: Address = Address::from_str_const("HVA8woqtGdvaDBy6ULphjnRfoWYCuLoKzQVdpKtjatBA");
const ASSOCIATED: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
// Pin the independently expected order and policy, including the SHA-256
// digest of the project key. The CLI supplies the raw transaction and
// the public project key for the separate VM registration.
const BUYER: Address = Address::from_str_const("Hw1HVuDUFsxdKbgQvoQ94uj9B9woGfjigepmvGWuiYuV");
const SELLER: Address = Address::from_str_const("DhFkqV22UGdjQxSU2uLGUUxiyLeUuKhu9NhMhvXE6pYL");
const CREATOR: Address = Address::from_str_const("H5jvnzsj6zMwGNkM7UAAB1x4SxQ7HGs79QF7iD1a67xn");
const MINT: Address = Address::from_str_const("7CUCuULACiSwp6W7VsAfv2kPhJULUhZJS27oEpX3bkVy");
const PROJECT_HASH: Address =
    Address::from_str_const("AmA5Et5mUUm5BW1Lvzy2hjgccsMRZuaKezFJntCQB8KK");
const MESSAGE: usize = 452;
const RECORD: usize = 2 + 1312 + 2420;

fn packet(extended: bool) -> (Vec<u8>, Vec<u8>) {
    let code = format!(
        r#"import {{rehearseLaunchGuard}} from "./cli/launch-guard.mjs";
           const {{typed, policy}} = rehearseLaunchGuard({extended});
           console.log(Buffer.from(typed).toString("base64"));
           console.log(Buffer.from(policy.publicKey).toString("base64"));"#
    );
    let out = Command::new("node")
        .current_dir("../..")
        .args(["--input-type=module", "-e", &code])
        .output()
        .expect("Node and the SDK dependencies are required");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let mut lines = std::str::from_utf8(&out.stdout).unwrap().lines();
    let wire = STANDARD.decode(lines.next().unwrap()).unwrap();
    let key = STANDARD.decode(lines.next().unwrap()).unwrap();
    assert!(lines.next().is_none());
    assert_eq!(key.len(), 1312);
    assert_eq!(hash(&key).to_bytes(), PROJECT_HASH.to_bytes());
    (wire, key)
}

fn ata(owner: Address, program: Address) -> Address {
    Address::find_program_address(
        &[owner.as_ref(), program.as_ref(), MINT.as_ref()],
        &ASSOCIATED,
    )
    .0
}

fn guard_policy() -> (Address, Vec<u8>) {
    let schedule = [1_800_000_000_u64, 86_400, 5_000_000]
        .map(u64::to_le_bytes)
        .concat();
    let (guard, _) = Address::find_program_address(
        &[
            b"qavvi-guard-v1",
            CREATOR.as_ref(),
            MINT.as_ref(),
            PROJECT_HASH.as_ref(),
            &schedule,
        ],
        &PROGRAM,
    );
    (guard, schedule)
}

// Parse only this deterministic sale layout. Exact lengths before indexing
// prevent short, trailing and alternate encodings from reaching verification.
fn valid_message(msg: &[u8], program: Address) -> bool {
    let (guard, _) = guard_policy();
    let source = ata(SELLER, program);
    let destination = ata(BUYER, program);
    let vault = ata(guard, program);
    let system = Address::default();
    let mut writes = [source, destination];
    let mut reads = [PROGRAM, system, program, guard, MINT, vault];
    writes.sort_unstable();
    reads.sort_unstable();
    let keys = [BUYER, SELLER]
        .into_iter()
        .chain(writes)
        .chain(reads)
        .collect::<Vec<_>>();
    if msg.len() != MESSAGE
        || msg[..8] != [0x82, 2, 0, 6, 12, 0, 0, 0]
        || msg[8..40] != hash(b"Qavvi public test packet only lifetime").to_bytes()
        || msg[40..42] != [3, 10]
        || !msg[42..362]
            .as_chunks::<32>()
            .0
            .iter()
            .eq(keys.iter().map(|a| a.as_ref()))
        || msg[362..366] != 200_000u32.to_le_bytes()
        || msg[366..370] != (16u32 * 1024 * 1024).to_le_bytes()
    {
        return false;
    }
    let index = |address| keys.iter().position(|k| *k == address).unwrap() as u8;
    // Three instruction headers, followed by account indices and data for
    // the custody check, buyer payment, and seller TransferChecked.
    msg[370..382]
        == [
            index(PROGRAM),
            7,
            35,
            0,
            index(system),
            2,
            12,
            0,
            index(program),
            4,
            10,
            0,
        ]
        && msg[382..389]
            == [
                index(guard),
                index(MINT),
                index(vault),
                0,
                1,
                index(source),
                index(destination),
            ]
        && msg[389] == 7
        && msg[390..398] == 50_000_000u64.to_le_bytes()
        && msg[398..406] == 3_600u64.to_le_bytes()
        && msg[406..414] == 1_150u64.to_le_bytes()
        && msg[414..422] == 0u64.to_le_bytes()
        && msg[422..424] == [1, 6]
        && msg[424..430] == [0, 1, 2, 0, 0, 0]
        && msg[430..438] == 20_000_000u64.to_le_bytes()
        && msg[438..443] == [index(source), index(MINT), index(destination), 1, 12]
        && msg[443..451] == 1_000_000u64.to_le_bytes()
        && msg[451] == 6
}

fn valid_record(record: &[u8], signer: Address, msg: &[u8]) -> bool {
    if record.len() != RECORD || record[0] != 1 {
        return false;
    }
    let public = &record[2..1314];
    let digest = hash(public);
    // The SDK fixture uses the canonical bump for both typed signers.
    let (derived, bump) = Address::find_program_address(
        &[b"typed-signer", &[1], digest.as_ref()],
        &Address::default(),
    );
    if signer != derived || record[1] != bump {
        return false;
    }
    let key = VerifyingKey::<false>::ref_from_bytes(public).unwrap();
    let sig = Signature::ref_from_bytes(&record[1314..]).unwrap();
    key.verify_with_context(msg, signer.as_ref(), sig).is_ok()
}

fn valid(wire: &[u8], token_program: Address) -> bool {
    wire.len() == MESSAGE + RECORD * 2
        && valid_message(&wire[..MESSAGE], token_program)
        && valid_record(&wire[MESSAGE..MESSAGE + RECORD], BUYER, &wire[..MESSAGE])
        && valid_record(&wire[MESSAGE + RECORD..], SELLER, &wire[..MESSAGE])
}

#[test]
#[ignore = "requires Node and SDK dependencies for deterministic typed packets"]
fn rust_checks_both_typed_signatures_addresses_and_purchase_terms() {
    for (extended, program) in [(false, token::ID), (true, token2022::ID)] {
        let (mut wire, _) = packet(extended);
        assert_eq!(wire.len(), 7920);
        assert!(valid(&wire, program));
        assert!(!valid(&wire[..7919], program));
        wire.push(0);
        assert!(!valid(&wire, program));
        wire.pop();
        for i in [
            0, 1, 2, 3, 4, 8, 40, 41, 42, 74, 106, 362, 366, 370, 382, 389, 390, 398, 406, 414,
            422, 423, 424, 430, 438, 443, 451,
        ] {
            wire[i] ^= 1;
            assert!(!valid(&wire, program), "message byte {i}");
            wire[i] ^= 1;
        }
        for (n, signer) in [BUYER, SELLER].into_iter().enumerate() {
            let start = MESSAGE + n * RECORD;
            for offset in [0, 1, 2, 1314] {
                wire[start + offset] ^= 1;
                assert!(!valid(&wire, program), "record {n} byte {offset}");
                wire[start + offset] ^= 1;
            }
            let record = &wire[start..start + RECORD];
            let key = VerifyingKey::<false>::ref_from_bytes(&record[2..1314]).unwrap();
            let sig = Signature::ref_from_bytes(&record[1314..]).unwrap();
            let msg = &wire[..MESSAGE];
            assert!(key.verify(msg, sig).is_err());
            assert!(key
                .verify_with_context(msg, [SELLER, BUYER][n].as_ref(), sig)
                .is_err());
            let mut changed = msg.to_vec();
            changed[430] ^= 1;
            assert!(!valid_record(record, signer, &changed));
        }
        wire[MESSAGE..].rotate_left(RECORD);
        assert!(!valid(&wire, program));
    }
}

fn sale_keys(wire: &[u8]) -> impl Iterator<Item = Address> + '_ {
    wire[42..362]
        .as_chunks::<32>()
        .0
        .iter()
        .map(|b| Address::new_from_array(*b))
}

// Decode from the verified bytes. Mollusk takes Instruction objects and
// supplies signer privileges, so signature checks must precede this step.
fn decode_sale(wire: &[u8], program: Address) -> Vec<Instruction> {
    assert!(valid(wire, program));
    let keys = sale_keys(wire).collect::<Vec<_>>();
    let writable = keys.len() - usize::from(wire[3]);
    let mut payload = &wire[382..MESSAGE];
    let ixs = wire[370..382]
        .as_chunks::<4>()
        .0
        .iter()
        .map(|head| {
            let (indices, rest) = payload.split_at(usize::from(head[1]));
            let (data, rest) = rest.split_at(u16::from_le_bytes([head[2], head[3]]) as usize);
            payload = rest;
            let metas = indices
                .iter()
                .map(|&i| AccountMeta {
                    pubkey: keys[usize::from(i)],
                    is_signer: i < wire[1],
                    is_writable: usize::from(i) < writable,
                })
                .collect();
            Instruction::new_with_bytes(keys[usize::from(head[0])], data, metas)
        })
        .collect();
    assert!(payload.is_empty());
    ixs
}

// Register using the real SBF program. Creator approval for setup is a VM
// fixture privilege. Both purchase signatures are verified separately above.
// ATAs, custody balance, clock and system balances are synthetic.
fn funded(svm: &mut Mollusk, program: Address, public: &[u8]) -> Vec<(Address, Account)> {
    let (guard, schedule) = guard_policy();
    let wallet = || Account::new(1_000_000_000, 0, &Address::default());
    let token_program = if program == token2022::ID {
        token2022::add_program(svm);
        token2022::keyed_account()
    } else {
        token::add_program(svm);
        token::keyed_account()
    };
    let mut mint = token::create_account_for_mint(Mint {
        supply: 100_000_000,
        decimals: 6,
        is_initialized: true,
        ..Mint::default()
    });
    mint.owner = program;
    let mut bank = vec![
        (CREATOR, wallet()),
        (BUYER, wallet()),
        (SELLER, wallet()),
        (guard, Account::default()),
        (MINT, mint),
        (PROGRAM, create_program_account_loader_v3(&PROGRAM)),
        keyed_account_for_system_program(),
        token_program,
    ];
    let write = vec![
        AccountMeta::new(CREATOR, true),
        AccountMeta::new(guard, false),
    ];
    let mut init = write.clone();
    init.push(AccountMeta::new_readonly(MINT, false));
    init.push(AccountMeta::new_readonly(Address::default(), false));
    let data = [&[0u8][..], PROJECT_HASH.as_ref(), &schedule].concat();
    let mut setup = vec![Instruction::new_with_bytes(PROGRAM, &data, init)];
    for (i, chunk) in public.chunks(800).enumerate() {
        let data = [&[1u8][..], &((i * 800) as u16).to_le_bytes(), chunk].concat();
        setup.push(Instruction::new_with_bytes(PROGRAM, &data, write.clone()));
    }
    for _ in 0..2 {
        setup.push(Instruction::new_with_bytes(PROGRAM, &[2], write.clone()));
    }
    svm.compute_budget.compute_unit_limit = 1_350_000;
    for step in setup {
        let result = svm.process_transaction_instructions(&[step], &bank, Some(&CREATOR));
        assert_eq!(result.raw_result, Ok(()));
        bank = result.resulting_accounts;
    }
    for (owner, amount) in [(guard, 50_000_000), (SELLER, 50_000_000), (BUYER, 0)] {
        let mut account = token::create_account_for_token_account(TokenAccount {
            mint: MINT,
            owner,
            amount,
            state: AccountState::Initialized,
            ..TokenAccount::default()
        });
        account.owner = program;
        if program == token2022::ID {
            account.data.extend([2, 7, 0, 0, 0]);
        }
        account.lamports = svm.sysvars.rent.minimum_balance(account.data.len());
        bank.push((ata(owner, program), account));
    }
    bank
}

// The bank includes the setup creator and uses a different order than the
// signed packet. Read every balance by address, including program accounts.
fn account(bank: &[(Address, Account)], key: Address) -> &Account {
    &bank.iter().find(|(k, _)| *k == key).unwrap().1
}

fn balances(wire: &[u8], bank: &[(Address, Account)]) -> (Vec<u64>, Vec<Value>) {
    let mint = account(bank, MINT);
    let decimals = Mint::unpack(&mint.data).unwrap().decimals;
    let mut lamports = vec![];
    let mut tokens = vec![];
    for (index, key) in sale_keys(wire).enumerate() {
        let a = account(bank, key);
        lamports.push(a.lamports);
        if a.owner == mint.owner && key != MINT {
            // Token-2022 appends extensions after the SPL base state.
            let state = TokenAccount::unpack(&a.data[..TokenAccount::LEN]).unwrap();
            assert_eq!(state.mint, MINT);
            tokens.push(json!({
                "accountIndex": index,
                "mint": state.mint.to_string(),
                "owner": state.owner.to_string(),
                "programId": a.owner.to_string(),
                "uiTokenAmount": { "amount": state.amount.to_string(), "decimals": decimals }
            }));
        }
    }
    assert_eq!(tokens.len(), 3);
    (lamports, tokens)
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hex = String::with_capacity(64);
    for byte in hash(data).to_bytes() {
        write!(hex, "{byte:02x}").unwrap();
    }
    hex
}

// Optional local replay of the verified bytes and the VM's instruction
// results. Mollusk neither processes the v2 envelope nor charges a fee.
fn export_evidence(
    wire: &[u8],
    program: Address,
    svm: &Mollusk,
    program_sha256: &str,
    before: &[(Address, Account)],
    result: &TransactionResult,
) {
    let Some(dir) = env::var_os("QAVVI_GUARD_EVIDENCE_DIR").filter(|d| !d.is_empty()) else {
        return;
    };
    let (pre, pre_tokens) = balances(wire, before);
    let (post, post_tokens) = balances(wire, &result.resulting_accounts);
    assert_eq!(pre.iter().sum::<u64>(), post.iter().sum::<u64>());
    let clock = &svm.sysvars.clock;
    let guard = guard_policy().0;
    let snapshot_account = |address| {
        let a = account(before, address);
        json!({
            "address": address.to_string(),
            "owner": a.owner.to_string(),
            "executable": a.executable,
            "data": STANDARD.encode(&a.data),
            "lamports": a.lamports.to_string()
        })
    };
    let evidence = json!({
        "synthetic": true,
        "source": "mollusk",
        "snapshot": {
            "format": "qavvi.launch-guard.snapshot.v1",
            "wireSha256": sha256_hex(wire),
            "program": PROGRAM.to_string(),
            "programSha256": program_sha256,
            "slot": clock.slot,
            "now": clock.unix_timestamp,
            "guard": snapshot_account(guard),
            "mint": snapshot_account(MINT),
            "vault": snapshot_account(ata(guard, program))
        },
        "result": {
            "version": wire[0] & 0x7f,
            "slot": clock.slot,
            "transaction": [STANDARD.encode(wire), "base64"],
            "meta": {
                "err": result.raw_result.as_ref().err(),
                "fee": 0,
                "computeUnitsConsumed": result.compute_units_consumed,
                "preBalances": pre, "postBalances": post,
                "preTokenBalances": pre_tokens, "postTokenBalances": post_tokens,
                "innerInstructions": [],
                "loadedAddresses": { "writable": [], "readonly": [] }
            }
        }
    });
    let token = if program == token::ID {
        "spl"
    } else {
        "token2022"
    };
    let outcome = if result.raw_result.is_ok() {
        "success"
    } else {
        "failure"
    };
    fs::create_dir_all(&dir).unwrap();
    let path = PathBuf::from(dir).join(format!("{token}-{outcome}.json"));
    fs::write(path, serde_json::to_vec(&evidence).unwrap()).unwrap();
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and Node SDK dependencies"]
fn decoded_typed_purchase_instructions_settle_or_revert_in_vm() {
    // Hash the same bytes passed to Mollusk, without reopening the ELF.
    let elf = load_program_elf("qavvi_launch_guard");
    let program_sha256 = sha256_hex(&elf);
    for (extended, program) in [(false, token::ID), (true, token2022::ID)] {
        let (wire, public) = packet(extended);
        let ixs = decode_sale(&wire, program);
        let mut svm = Mollusk::default();
        svm.add_program_with_loader_and_elf(&PROGRAM, &loader_keys::LOADER_V3, &elf);
        svm.warp_to_slot(1000);
        svm.sysvars.clock.unix_timestamp = 1_800_000_000;
        let bank = funded(&mut svm, program, &public);
        let guard = guard_policy().0;
        let index = |key| bank.iter().position(|(k, _)| *k == key).unwrap();
        let budget = u32::from_le_bytes(wire[362..366].try_into().unwrap());
        svm.compute_budget.compute_unit_limit = u64::from(budget);
        // Registration needs CPI, but this sale has only top-level instructions.
        // Forbid nested execution before reporting an empty inner instruction list.
        svm.compute_budget.max_instruction_stack_depth = 1;
        // The exact same signed message must fail one raw unit below its floor.
        let mut low = bank.clone();
        for (owner, amount) in [(guard, 49_999_999u64), (SELLER, 50_000_001u64)] {
            low[index(ata(owner, program))].1.data[64..72].copy_from_slice(&amount.to_le_bytes());
        }
        let fail = svm.process_transaction_instructions(&ixs, &low, Some(&BUYER));
        assert_eq!(
            fail.program_result,
            TransactionProgramResult::Failure(0, ProgramError::InsufficientFunds)
        );
        assert!((1..=u64::from(budget)).contains(&fail.compute_units_consumed));
        assert_eq!(fail.resulting_accounts, low);
        let result = svm.process_transaction_instructions(&ixs, &bank, Some(&BUYER));
        assert_eq!(result.raw_result, Ok(()));
        assert!((1..=u64::from(budget)).contains(&result.compute_units_consumed));
        let after = &result.resulting_accounts;
        assert_eq!(after[index(BUYER)].1.lamports, 980_000_000);
        assert_eq!(after[index(SELLER)].1.lamports, 1_020_000_000);
        let amount = |owner| {
            u64::from_le_bytes(
                after[index(ata(owner, program))].1.data[64..72]
                    .try_into()
                    .unwrap(),
            )
        };
        assert_eq!(amount(BUYER), 1_000_000);
        assert_eq!(amount(SELLER), 49_000_000);
        assert_eq!(amount(guard), 50_000_000);
        for key in [guard, MINT, ata(guard, program)] {
            assert_eq!(account(after, key), account(&bank, key));
        }
        export_evidence(&wire, program, &svm, &program_sha256, &low, &fail);
        export_evidence(&wire, program, &svm, &program_sha256, &bank, &result);
        println!(
            "Decoded purchase instructions only, synthetic signer privileges, {program}, {} CU",
            result.compute_units_consumed
        );
    }
}
