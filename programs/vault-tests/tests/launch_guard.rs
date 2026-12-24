//! Local, isolated SVM. No RPC or real balances. Token-2022 uses Qavvi's
//! recorded mint bytes. All wallets and ATA balances are synthetic. The SDK
//! and Rust check sale signatures separately. Mollusk supplies instruction
//! signer privileges and applies no fee.
use base64::{engine::general_purpose::STANDARD, Engine};
use mollusk_svm::{
    program::keyed_account_for_system_program, result::types::TransactionProgramResult, Mollusk,
};
use mollusk_svm_programs_token::{token, token2022};
use serde_json::{json, Value};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_message::Message;
use solana_program_error::ProgramError;
use solana_signature::Signature;
use spl_token_interface::{
    instruction::transfer_checked,
    state::{Account as TokenAccount, AccountState, Mint},
};
use std::{
    process::{Command, Stdio},
    str::FromStr,
    sync::OnceLock,
};

const PROGRAM: Address = Address::from_str_const("HVA8woqtGdvaDBy6ULphjnRfoWYCuLoKzQVdpKtjatBA");
const MAX_CU: u64 = 1_400_000;
const START: u64 = 1_800_000_000;
const DAY: u64 = 86_400;
const CLIFF: u64 = START + DAY * 2;
const DEPOSIT: u64 = 50_000_000;
const CAP: u64 = 5_000_000;
const PRICE: u64 = 20_000_000;
const SALE: u64 = 1_000_000;

fn sdk(program: Address, snapshot: Option<Value>) -> Value {
    let mut runner = Command::new("node");
    // Cargo runs integration tests from the package root.
    runner.arg("../../scripts/launch-guard-fixtures.mjs");
    if program == token2022::ID {
        runner.arg("--token-2022");
    }
    let output = if let Some(input) = snapshot {
        let mut child = runner
            .arg("--inspect")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        serde_json::to_writer(child.stdin.take().unwrap(), &input).unwrap();
        child.wait_with_output().unwrap()
    } else {
        runner
            .output()
            .expect("Node and the SDK dependencies are required")
    };
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).unwrap()
}

#[derive(Clone, Copy)]
struct Fixture {
    token: Address,
    data: &'static Value,
}

fn fixtures() -> [Fixture; 2] {
    static CLASSIC: OnceLock<Value> = OnceLock::new();
    static EXTENDED: OnceLock<Value> = OnceLock::new();
    [(token::ID, &CLASSIC), (token2022::ID, &EXTENDED)].map(|(token, cell)| {
        let data = cell.get_or_init(|| sdk(token, None));
        assert_eq!(data["program"], PROGRAM.to_string());
        Fixture { token, data }
    })
}

fn address(v: &Value) -> Address {
    Address::from_str(v.as_str().unwrap()).unwrap()
}

fn decode(v: &Value) -> Instruction {
    let keys = v["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| AccountMeta {
            pubkey: address(&m["address"]),
            is_signer: m["signer"].as_bool().unwrap(),
            is_writable: m["writable"].as_bool().unwrap(),
        })
        .collect();
    let data = STANDARD.decode(v["data"].as_str().unwrap()).unwrap();
    Instruction::new_with_bytes(address(&v["program"]), &data, keys)
}

fn wallet() -> Account {
    Account::new(1_000_000_000, 0, &Address::default())
}

impl Fixture {
    fn key(self, name: &str) -> Address {
        address(&self.data[name])
    }

    fn ix(self, name: &str) -> Instruction {
        decode(&self.data[name])
    }

    fn steps(self, name: &str) -> Vec<Instruction> {
        self.data[name]
            .as_array()
            .unwrap()
            .iter()
            .map(decode)
            .collect()
    }

    fn token_account(self, owner: &str, amount: u64) -> Account {
        let mut account = token::create_account_for_token_account(TokenAccount {
            mint: self.key("mint"),
            owner: self.key(owner),
            amount,
            state: AccountState::Initialized,
            ..TokenAccount::default()
        });
        if self.token == token2022::ID {
            account.owner = self.token;
            account.data.extend([2, 7, 0, 0, 0]); // Account + ImmutableOwner
        }
        account
    }

    fn transfer(self, from: &str, to: &str, authority: &str, amount: u64) -> Instruction {
        // TransferChecked has the same encoding for both programs.
        let mut ix = transfer_checked(
            &token::ID,
            &self.key(from),
            &self.key("mint"),
            &self.key(to),
            &self.key(authority),
            &[],
            amount,
            6,
        )
        .unwrap();
        ix.program_id = self.token;
        ix
    }

    // Two-party sale. The buyer pays native SOL and the seller transfers
    // free inventory of the same mint. Neither signs for the creator.
    fn sale(self, name: &str) -> [Instruction; 3] {
        self.steps(name).try_into().unwrap()
    }

    // Confirm that the bytes signed and verified in JS are the exact legacy
    // message compiled for the VM sale, with the fixture's synthetic blockhash.
    fn check_packet(self, order: &[Instruction]) {
        let packet = STANDARD
            .decode(self.data["packet"].as_str().unwrap())
            .unwrap();
        assert_eq!(packet[0], 2);
        let mut msg = Message::new(order, Some(&self.key("buyer")));
        msg.recent_blockhash = self.key("blockhash").to_bytes().into();
        assert_eq!(
            &msg.account_keys[..2],
            &[self.key("buyer"), self.key("seller")]
        );
        assert_eq!(packet[129..], msg.serialize());
        assert_eq!(packet.len(), 565);
        for (sig, signer) in packet[1..129]
            .as_chunks::<64>()
            .0
            .iter()
            .zip(&msg.account_keys)
        {
            assert!(Signature::from(*sig).verify(signer.as_ref(), &packet[129..]));
        }
    }
}

struct World {
    f: Fixture,
    svm: Mollusk,
    bank: Vec<(Address, Account)>,
}

impl World {
    fn new(f: Fixture) -> Self {
        let mut svm = Mollusk::new(&PROGRAM, "qavvi_launch_guard");
        svm.compute_budget.compute_unit_limit = MAX_CU;
        let program = if f.token == token2022::ID {
            token2022::add_program(&mut svm);
            token2022::keyed_account()
        } else {
            token::add_program(&mut svm);
            token::keyed_account()
        };
        let mut mint = token::create_account_for_mint(Mint {
            is_initialized: true,
            supply: DEPOSIT * 2,
            decimals: 6,
            ..Mint::default()
        });
        mint.owner = f.token;
        if f.token == token2022::ID {
            let snapshot: Value = serde_json::from_slice(
                &std::fs::read("../../tests/fixtures/authorities/qavvi.json").unwrap(),
            )
            .unwrap();
            assert_eq!(address(&snapshot["address"]), f.key("mint"));
            assert_eq!(address(&snapshot["account"]["owner"]), f.token);
            assert_eq!(snapshot["account"]["executable"], false);
            mint.data = STANDARD
                .decode(snapshot["account"]["data"][0].as_str().unwrap())
                .unwrap();
            assert_eq!(mint.data.len(), 408);
            mint.lamports = svm.sysvars.rent.minimum_balance(mint.data.len());
        }
        let bank = vec![
            (f.key("creator"), wallet()),
            (f.key("buyer"), wallet()),
            (f.key("seller"), wallet()),
            (f.key("guard"), Account::default()),
            (f.key("mint"), mint),
            keyed_account_for_system_program(),
            program,
        ];
        let mut world = Self { f, svm, bank };
        world.at(START);
        world
    }

    fn at(&mut self, time: u64) {
        self.svm.warp_to_slot(1_000 + (time - START) * 5 / 2);
        self.svm.sysvars.clock.unix_timestamp = time as i64;
    }

    fn account(&self, name: &str) -> &Account {
        &self
            .bank
            .iter()
            .find(|(k, _)| *k == self.f.key(name))
            .unwrap()
            .1
    }

    fn account_mut(&mut self, name: &str) -> &mut Account {
        &mut self
            .bank
            .iter_mut()
            .find(|(k, _)| *k == self.f.key(name))
            .unwrap()
            .1
    }

    fn data_mut(&mut self, name: &str) -> &mut Vec<u8> {
        &mut self.account_mut(name).data
    }

    fn read(&self, name: &str, offset: usize) -> u64 {
        u64::from_le_bytes(
            self.account(name).data[offset..offset + 8]
                .try_into()
                .unwrap(),
        )
    }

    fn queue_status(&self) -> [u64; 4] {
        [128, 136, 144, 152].map(|offset| self.read("guard", offset))
    }

    #[track_caller]
    fn approve(&mut self, ixs: &[Instruction], payer: &str) {
        // Mollusk has no transaction preprocessing. Validate the SDK budget
        // instruction, apply its limit to the VM and count its wire bytes.
        let requested = match (ixs[0].program_id, ixs[0].data[0]) {
            (PROGRAM, 2) if self.account("guard").data.len() > 10_240 => {
                Some(("prepareBudget", 1_350_000))
            }
            (PROGRAM, 4) => Some(("queueBudget", 450_000)),
            _ => None,
        };
        let mut wire_ixs = Vec::new();
        self.svm.compute_budget.compute_unit_limit = if let Some((name, expected)) = requested {
            let budget = self.f.ix(name);
            assert_eq!(
                budget.program_id,
                Address::from_str_const("ComputeBudget111111111111111111111111111111")
            );
            assert!(budget.accounts.is_empty());
            assert_eq!(budget.data[0], 2);
            let limit = u32::from_le_bytes(budget.data[1..].try_into().unwrap());
            assert_eq!(limit, expected);
            wire_ixs.push(budget);
            u64::from(limit)
        } else {
            200_000 * ixs.len() as u64
        };
        wire_ixs.extend_from_slice(ixs);
        let result =
            self.svm
                .process_transaction_instructions(ixs, &self.bank, Some(&self.f.key(payer)));
        assert_eq!(result.raw_result, Ok(()));
        let cu = result.compute_units_consumed;
        assert!((1..=self.svm.compute_budget.compute_unit_limit).contains(&cu));
        self.svm.compute_budget.compute_unit_limit = MAX_CU;
        let msg = Message::new(&wire_ixs, Some(&self.f.key(payer)));
        let sigs = usize::from(msg.header.num_required_signatures);
        assert_eq!(sigs, if ixs.len() >= 3 { 2 } else { 1 });
        let bytes = msg.serialize().len() + 1 + 64 * sigs;
        assert!(bytes <= 1232);
        println!(
            "VM token {}, program {}, opcode {}, {} ix, {cu} CU, {bytes} legacy bytes including budget",
            self.f.token,
            ixs[0].program_id,
            ixs[0].data[0],
            ixs.len()
        );
        self.bank = result.resulting_accounts;
    }

    #[track_caller]
    fn reject(&self, ixs: &[Instruction], failed: usize) -> ProgramError {
        // An unrelated payer keeps the creator from implicitly signing.
        let result =
            self.svm
                .process_transaction_instructions(ixs, &self.bank, Some(&self.f.key("buyer")));
        assert_eq!(
            result.resulting_accounts, self.bank,
            "failed transaction left writes"
        );
        match result.program_result {
            TransactionProgramResult::Failure(i, err) => {
                assert_eq!(i, failed);
                err
            }
            other => panic!("expected controlled rejection, got {other:?}"),
        }
    }

    fn funded(f: Fixture) -> Self {
        Self::new(f).deposit()
    }

    fn deposit(self) -> Self {
        let mut w = self;
        let f = w.f;
        for step in f.steps("setup") {
            w.approve(&[step], "creator");
        }
        assert_eq!(w.account("guard").data.len(), 24440);
        assert_eq!(w.account("guard").owner, PROGRAM);
        assert_eq!(
            w.account("guard").lamports,
            w.svm.sysvars.rent.minimum_balance(24440)
        );
        assert_eq!(w.queue_status(), [0; 4]);
        // Existing synthetic ATAs. Only fund after the key is prepared.
        w.bank.extend([
            (f.key("vault"), f.token_account("guard", 0)),
            (f.key("destination"), f.token_account("creator", DEPOSIT)),
            (f.key("sellerAta"), f.token_account("seller", DEPOSIT)),
            (f.key("buyerAta"), f.token_account("buyer", 0)),
        ]);
        for (_, account) in &mut w.bank {
            if account.owner == f.token {
                account.lamports = w.svm.sysvars.rent.minimum_balance(account.data.len());
            }
        }
        w.approve(
            &[f.transfer("destination", "vault", "creator", DEPOSIT)],
            "creator",
        );
        assert_eq!(w.read("vault", 64), DEPOSIT);
        assert_eq!(w.read("destination", 64), 0);
        w
    }

    fn request(&mut self, name: &str) {
        for step in self.f.steps(name) {
            self.approve(&[step], "creator");
        }
        assert!(self.account("guard").data[1472..3892]
            .iter()
            .all(|b| *b == 0));
    }
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and SDK dependencies"]
fn registration_requires_committed_key_and_fixed_mint() {
    for f in fixtures() {
        let mut w = World::new(f);
        let setup = f.steps("setup");
        for offset in [0, 46] {
            // Mint and freeze authorities.
            w.data_mut("mint")[offset] = 1;
            w.reject(&setup[..1], 0);
            w.data_mut("mint")[offset] = 0;
        }
        let mut short = setup[0].clone();
        short.data[41..49].copy_from_slice(&(DAY - 1).to_le_bytes());
        w.reject(&[short], 0);
        let mut changed = setup[0].clone();
        changed.data[49..57].copy_from_slice(&(CAP + 1).to_le_bytes());
        w.reject(&[changed], 0); // Valid terms, but a different schedule PDA.
        w.account_mut("guard").lamports = 1;
        w.approve(&setup[..1], "creator");
        assert_eq!(
            w.account("creator").lamports,
            1_000_000_001 - w.svm.sysvars.rent.minimum_balance(24440)
        );
        w.reject(&setup[..1], 0); // No reset.
        let mut other = setup[1].clone();
        other.accounts[0].pubkey = f.key("seller");
        w.reject(&[other], 0);
        let mut too_large = setup[1].clone();
        too_large.data.push(1);
        w.reject(&[too_large], 0);
        w.approve(&setup[1..2], "creator");
        w.reject(&setup[3..4], 0); // Missing key chunk, recoverable.
        for step in &setup[2..] {
            w.approve(std::slice::from_ref(step), "creator");
        }
        for step in &setup {
            w.reject(std::slice::from_ref(step), 0);
        }
    }
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and SDK dependencies"]
fn atomic_sale_reverts_if_lock_changes_or_seller_cannot_deliver() {
    for f in fixtures() {
        let mut w = World::funded(f);
        let order = f.sale("sale");
        f.check_packet(&order);
        let mut oversell = order.clone();
        oversell[2] = f.transfer("sellerAta", "buyerAta", "seller", DEPOSIT + 1);
        w.reject(&oversell, 2);
        let before = w.account("guard").clone();
        w.approve(&order, "buyer");
        assert_eq!(w.account("buyer").lamports, 1_000_000_000 - PRICE);
        assert_eq!(w.account("seller").lamports, 1_000_000_000 + PRICE);
        assert_eq!(w.read("sellerAta", 64), DEPOSIT - SALE);
        assert_eq!(w.read("buyerAta", 64), SALE);
        assert_eq!(w.read("vault", 64), DEPOSIT);
        assert_eq!(w.account("guard"), &before);

        w.request("queue");
        assert_eq!(w.queue_status(), [1, CAP, CLIFF, 0]);
        w.reject(&order, 0); // Stale nonce.
        w.reject(&f.sale("pending"), 0); // Current nonce but pending release.
        let mut late = order;
        late.rotate_left(1);
        w.reject(&late, 2); // Both transfers succeeded before the failed assertion.

        w.at(CLIFF - 8);
        // The JS preflight must agree on both sides of the time boundary.
        let snapshot = |name: &str| {
            let acc = w.account(name);
            json!({"address": f.key(name).to_string(), "owner": acc.owner.to_string(),
               "executable": acc.executable, "data": STANDARD.encode(&acc.data)})
        };
        let limits = sdk(
            f.token,
            Some(json!({
                "guard": snapshot("guard"), "mint": snapshot("mint"), "vault": snapshot("vault"),
                "now": w.svm.sysvars.clock.unix_timestamp, "slot": w.svm.sysvars.clock.slot,
            })),
        );
        assert_eq!(limits, json!(["50000000", "45000000"]));
        w.approve(&f.sale("beforeCliff"), "buyer"); // Full balance through t+7.
        let err = w.reject(&f.sale("atCliff"), 0); // Withdrawal matures at t+8.
        assert_eq!(err, ProgramError::InsufficientFunds);
        w.approve(&f.sale("remaining"), "buyer"); // Deposit minus pending is covered.
        assert_eq!(w.read("buyerAta", 64), 3 * SALE);
        assert_eq!(w.read("vault", 64), DEPOSIT);
    }
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and SDK dependencies"]
fn buyer_checks_live_custody_and_short_expiry() {
    for f in fixtures() {
        let mut w = World::funded(f);
        for (offset, bad) in [(72, 1), (108, 2), (109, 1), (121, 1), (129, 1)] {
            let prior = w.data_mut("vault")[offset];
            w.data_mut("vault")[offset] = bad;
            w.reject(&f.sale("sale"), 0);
            w.data_mut("vault")[offset] = prior;
        }
        let mut substitute = f.sale("sale");
        substitute[0].accounts[2].pubkey = f.key("sellerAta");
        w.reject(&substitute, 0);
        for (offset, value) in [
            (1, 0),
            (1, DEPOSIT + 1),
            (9, 0),
            (9, DAY),
            (17, 1151),
            (25, 1),
        ] {
            let mut invalid = f.sale("sale");
            invalid[0].data[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
            w.reject(&invalid, 0);
        }
        let mut invalid = f.sale("sale");
        invalid[0].data[33] = 2;
        w.reject(&invalid, 0);
        w.at(START + 60); // Inclusive slot 1150.
        w.approve(&f.sale("sale"), "buyer");
        w.at(START + 61);
        w.reject(&f.sale("sale"), 0);
    }
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and SDK dependencies"]
fn wallet_and_post_quantum_approval_bind_release() {
    for f in fixtures() {
        let mut w = World::funded(f);
        let queue = f.steps("queue");
        let (request, fragments) = queue.split_last().unwrap();
        let mut unsigned = request.clone();
        unsigned.accounts[0].is_signer = false;
        let mut altered = request.clone();
        altered.data[9..17].copy_from_slice(&(CAP - 1).to_le_bytes());
        let mut excessive = request.clone();
        excessive.data[9..17].copy_from_slice(&(CAP + 1).to_le_bytes());
        for part in fragments {
            w.approve(std::slice::from_ref(part), "creator");
        }
        w.reject(&[unsigned], 0);
        assert_eq!(
            w.reject(&[altered], 0),
            ProgramError::MissingRequiredSignature
        );
        assert_eq!(w.reject(&[excessive], 0), ProgramError::InvalidArgument);
        let mut corrupt = fragments[0].clone();
        corrupt.data[3] ^= 1;
        w.approve(&[corrupt], "creator");
        w.reject(std::slice::from_ref(request), 0);
        w.approve(&fragments[..1], "creator");
        w.at(START + 61);
        w.reject(std::slice::from_ref(request), 0); // Expired queue.
        w.at(START);
        w.approve(std::slice::from_ref(request), "creator");
        assert_eq!(w.queue_status(), [1, CAP, CLIFF, 0]);
        w.reject(std::slice::from_ref(request), 0);
        w.at(CLIFF - 1);
        w.reject(&[f.ix("execute")], 0);
        w.at(CLIFF);
        // A correctly signed second request cannot replace a pending release.
        let replacement = f.steps("secondQueue");
        for part in &replacement[..4] {
            w.approve(std::slice::from_ref(part), "creator");
        }
        w.reject(&replacement[4..], 0);
        assert_eq!(w.queue_status(), [1, CAP, CLIFF, 0]);
        let mut redirect = f.ix("execute");
        redirect.accounts[3].pubkey = f.key("buyerAta");
        w.reject(&[redirect], 0);
        w.reject(&[f.ix("secondExecute")], 0);
        w.approve(&[f.ix("execute")], "buyer"); // Third-party executor.
        assert_eq!(w.queue_status(), [1, 0, 0, CLIFF + DAY]);
        assert_eq!(w.read("destination", 64), CAP);
        assert_eq!(w.read("vault", 64), DEPOSIT - CAP);
        w.reject(&[f.ix("execute")], 0);
        w.approve(&[f.ix("after")], "buyer");

        w.request("secondQueue");
        assert_eq!(w.queue_status(), [2, CAP, CLIFF + DAY, CLIFF + DAY]);
        w.at(CLIFF + DAY - 1);
        w.reject(&[f.ix("secondExecute")], 0);
        w.at(CLIFF + DAY);
        w.reject(&[f.ix("execute")], 0);
        w.approve(&[f.ix("secondExecute")], "buyer");
        assert_eq!(w.queue_status(), [2, 0, 0, CLIFF + 2 * DAY]);
        assert_eq!(w.read("destination", 64), 2 * CAP);
        assert_eq!(w.read("vault", 64), DEPOSIT - 2 * CAP);
    }
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and SDK dependencies"]
fn withdrawal_and_sale_in_one_message_preserve_the_floor() {
    for f in fixtures() {
        let mut w = World::funded(f);
        w.request("queue");
        w.at(CLIFF);

        // Sequences that release too much must roll back the transfer CPI,
        // pending release, and recipient balance even with a writable guard.
        let mut release_first = vec![f.ix("execute")];
        release_first.extend(f.sale("atCliff"));
        assert_eq!(w.reject(&release_first, 1), ProgramError::InsufficientFunds);
        assert_eq!(w.queue_status(), [1, CAP, CLIFF, 0]);

        // Reversing the order cannot make a matured withdrawal disappear.
        let mut buy_first = f.sale("atCliff").to_vec();
        buy_first.push(f.ix("execute"));
        assert_eq!(w.reject(&buy_first, 0), ProgramError::InsufficientFunds);

        // The lower floor remains protected even if the entire queued
        // withdrawal executes in this very same message.
        buy_first[0] = f.sale("remaining")[0].clone();
        w.approve(&buy_first, "buyer");
        assert_eq!(w.read("vault", 64), DEPOSIT - CAP);
        assert_eq!(w.read("destination", 64), CAP);
        assert_eq!(w.read("buyerAta", 64), SALE);
        assert_eq!(w.account("buyer").lamports, 1_000_000_000 - PRICE);
        assert_eq!(w.queue_status(), [1, 0, 0, CLIFF + DAY]);
    }
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and SDK dependencies"]
fn token_2022_metadata_and_immutable_owner_are_checked_again_on_use() {
    let [_, f] = fixtures();
    assert_eq!(f.token, token2022::ID);
    let mut w = World::new(f);
    let setup = f.steps("setup");
    let mint = w.account("mint").data.clone();

    // Mint padding, discriminator, TLV type and size, both update authorities,
    // both self-references, a malformed UTF-8 field and a bogus Borsh length.
    for (offset, mask) in [
        (82, 1),
        (165, 1),
        (166, 1),
        (168, 1),
        (170, 1),
        (202, 1),
        (234, 1),
        (236, 1),
        (238, 1),
        (270, 1),
        (306, 0x80),
        (305, 0xff),
    ] {
        w.data_mut("mint")[offset] ^= mask;
        assert_eq!(w.reject(&setup[..1], 0), ProgramError::InvalidAccountData);
        w.data_mut("mint")[offset] ^= mask;
    }
    for len in [81, 83, 165, 166, 234, 235, 355, mint.len() - 1] {
        w.data_mut("mint").truncate(len);
        w.reject(&setup[..1], 0);
        w.data_mut("mint").clone_from(&mint);
    }
    // A plain Token-2022 mint is also eligible.
    w.data_mut("mint").truncate(82);
    w.approve(&setup[..1], "creator");

    let mut w = World::funded(f);
    let order = f.sale("sale");
    for (kind, len) in [(1, 108), (12, 32), (14, 64), (18, 64)] {
        // A transfer fee, permanent delegate, hook or duplicate pointer.
        let data = w.data_mut("mint");
        data.extend([kind, 0, len, 0]);
        data.resize(data.len() + usize::from(len), 1);
        w.reject(&order, 0);
        w.data_mut("mint").clone_from(&mint);
    }
    w.data_mut("vault")[166] = 8;
    w.reject(&order, 0);
    w.data_mut("vault")[166] = 7;
    w.data_mut("vault").extend([8, 0, 1, 0, 1]); // Additional MemoTransfer.
    w.reject(&order, 0);
    w.data_mut("vault").truncate(170);
    w.account_mut("vault").owner = token::ID;
    w.reject(&order, 0);
    w.account_mut("vault").owner = token2022::ID;
    w.approve(&order, "buyer");

    w.request("queue");
    w.at(CLIFF);
    w.data_mut("destination").truncate(165); // Missing ImmutableOwner.
    w.reject(&[f.ix("execute")], 0);
    assert_eq!(w.queue_status(), [1, CAP, CLIFF, 0]);
    w.data_mut("destination").extend([2, 7, 0, 0, 0]);
    w.approve(&[f.ix("execute")], "buyer");
    assert_eq!(w.read("destination", 64), CAP);
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and SDK dependencies"]
fn sale_checks_both_live_token_accounts_and_signers() {
    for f in fixtures() {
        let mut w = World::funded(f);
        let order = f.sale("sale");
        assert_eq!(order[0].data[0], 7);
        for ata in ["buyerAta", "sellerAta"] {
            let clean = w.account(ata).clone();
            for offset in [0, 32, 72, 108, 109, 121, 129] {
                // Wrong mint, reassigned owner, delegate, frozen, native,
                // delegated amount and close authority respectively.
                w.data_mut(ata)[offset] ^= if offset == 108 { 3 } else { 1 };
                assert_eq!(w.reject(&order, 0), ProgramError::InvalidAccountData);
                *w.account_mut(ata) = clean.clone();
            }
            w.account_mut(ata).owner = Address::default();
            w.reject(&order, 0);
            *w.account_mut(ata) = clean;
        }
        let mut wrong_decimals = order.clone();
        wrong_decimals[0].data[34] += 1;
        w.reject(&wrong_decimals, 0);
        let mut alias = order.clone();
        alias[0].accounts[6].pubkey = f.key("sellerAta");
        w.reject(&alias, 0);
        let mut issuer = order.clone();
        issuer[0].accounts[4].pubkey = f.key("creator");
        assert_eq!(w.reject(&issuer, 0), ProgramError::InvalidArgument);
        // Isolate signer checks from the union of privileges in the
        // payment, token instruction, and implicit fee-payer signature.
        for index in [3, 4] {
            let mut unsigned = order[0].clone();
            unsigned.accounts[index].is_signer = false;
            let result = w.svm.process_transaction_instructions(
                &[unsigned],
                &w.bank,
                Some(&f.key("creator")),
            );
            assert_eq!(result.resulting_accounts, w.bank);
            assert!(matches!(
                result.program_result,
                TransactionProgramResult::Failure(0, ProgramError::MissingRequiredSignature)
            ));
        }
        let supply = w.read("mint", 36);
        w.data_mut("sellerAta")[64..72].copy_from_slice(&supply.to_le_bytes());
        w.reject(&order, 0);
        w.data_mut("sellerAta")[64..72].copy_from_slice(&DEPOSIT.to_le_bytes());
        w.approve(&order, "buyer");
    }
}

#[test]
#[ignore = "requires compiled Launch Guard ELF and SDK dependencies"]
fn largest_metadata_record_fits_the_vm_budget() {
    let [_, f] = fixtures();
    let mut w = World::new(f);
    // Replace the metadata value in memory with a synthetic max-length
    // payload. All 32 unique keys share a long multibyte UTF-8 prefix.
    let data = w.data_mut("mint");
    data.truncate(302); // Keep through the metadata's mint address.
    data[236..238].copy_from_slice(&4096u16.to_le_bytes());
    data.extend([0; 8]); // Empty name and symbol.
    data.extend(48u32.to_le_bytes());
    data.extend([b'a'; 48]);
    data.extend(32u32.to_le_bytes());
    for i in 0..32 {
        data.extend(116u32.to_le_bytes());
        for _ in 0..57 {
            data.extend([0xc2, 0xa1]);
        }
        data.extend([b'x', b'A' + i]);
        data.extend([0; 4]);
    }
    assert_eq!(data.len(), 238 + 4096);
    let rent = w.svm.sysvars.rent.minimum_balance(238 + 4096);
    w.account_mut("mint").lamports = rent;
    let mut w = w.deposit();
    w.approve(&f.sale("sale"), "buyer");
    w.request("queue");
    w.at(CLIFF);
    w.approve(&[f.ix("execute")], "buyer");
    assert_eq!(w.read("destination", 64), CAP);
}
