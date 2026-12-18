//! Run Raydium's hash-pinned executable against a frozen public pool. No RPC,
//! wallet, private key, or transaction submission occurs inside the VM.
mod common;

use common::*;
use mollusk_svm::{program::create_program_account_loader_v3, result::ProgramResult, Mollusk};
use mollusk_svm_programs_token::token;
use serde_json::Value;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_program_error::ProgramError;
use spl_token_interface::state::{Account as TokenAccount, AccountState};
use std::str::FromStr;

fn read(accounts: &[(Address, Account)], key: Address, offset: usize) -> u64 {
    let bytes = &lookup(accounts, key).data;
    u64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
}

fn lookup(accounts: &[(Address, Account)], key: Address) -> &Account {
    &accounts.iter().find(|(k, _)| *k == key).unwrap().1
}

#[test]
fn raydium_swap_with_signed_floor() {
    run_swap(Vec::new());
}

fn run_swap(extra: Vec<(Address, Account)>) -> (Mollusk, Vec<(Address, Account)>) {
    let f = fixture(include_str!("../../../tests/fixtures/vault-swap.json"));
    let keys = keys(&f);
    let (mut svm, state) = register();
    svm.compute_budget.compute_unit_limit = 600_000;
    let snapshot: Value = serde_json::from_str(include_str!("pool.json")).unwrap();
    svm.sysvars.clock.unix_timestamp = snapshot["unixTimestamp"].as_i64().unwrap() + 1;
    let raydium = keys[12];
    svm.add_program(&raydium, "raydium_cpmm");

    let mut initial = vec![
        (keys[0], state),
        token::keyed_account(),
        (raydium, create_program_account_loader_v3(&raydium)),
    ];
    initial.extend(extra);
    for (k, value) in snapshot["accounts"].as_object().unwrap() {
        let addr = Address::from_str(k).unwrap();
        let mut account = Account::default();
        account.owner = Address::from_str(value["owner"].as_str().unwrap()).unwrap();
        account.lamports = value["lamports"].as_u64().unwrap();
        account.data = decode(value, "data");
        initial.push((addr, account));
    }
    // Synthetic user accounts. WSOL requires the native reserve in lamports.
    for (idx, mint, amt) in [(4, 9, 500_000u64), (5, 10, 0u64)] {
        let mut acct = Account::new(svm.sysvars.rent.minimum_balance(165), 165, &token::ID);
        acct.data[..32].copy_from_slice(keys[mint].as_ref());
        acct.data[32..64].copy_from_slice(keys[0].as_ref());
        acct.data[64..72].copy_from_slice(&amt.to_le_bytes());
        acct.data[108] = 1;
        if idx == 4 {
            acct.data[109] = 1;
            acct.data[113..121].copy_from_slice(&acct.lamports.to_le_bytes());
            acct.lamports += amt;
        }
        initial.push((keys[idx], acct));
    }
    let metas = keys
        .iter()
        .enumerate()
        .map(|(i, k)| {
            if matches!(i, 0 | 3 | 4 | 5 | 6 | 7 | 11) {
                AccountMeta::new(*k, false)
            } else {
                AccountMeta::new_readonly(*k, false)
            }
        })
        .collect();
    let ix = Instruction::new_with_bytes(ID, &decode(&f, "data"), metas);
    check_wire_size(std::slice::from_ref(&ix));
    let mut edited = ix.clone();
    edited.data[25] ^= 1;
    let rejected = svm.process_instruction(&edited, &initial);
    assert_eq!(
        rejected.program_result,
        ProgramResult::Failure(ProgramError::MissingRequiredSignature)
    );
    assert_eq!(rejected.resulting_accounts, initial);

    // A real market can move after approval. Keep the signature, minimum
    // and accounts identical, but reduce the pool's USDC reserves by 5%.
    // A failing CPI must roll back the vault nonce and every balance.
    let mut moved = initial.clone();
    let reserve = read(&moved, keys[7], 64);
    let (_, output) = moved.iter_mut().find(|(key, _)| *key == keys[7]).unwrap();
    output.data[64..72].copy_from_slice(&(reserve * 95 / 100).to_le_bytes());
    let blocked = svm.process_instruction(&ix, &moved);
    assert_eq!(
        blocked.program_result,
        ProgramResult::Failure(ProgramError::Custom(6005)) // Raydium ExceededSlippage
    );
    assert_eq!(blocked.resulting_accounts, moved);

    let result = svm.process_instruction(&ix, &initial);
    assert_eq!(result.raw_result, Ok(()));
    let after = result.resulting_accounts;
    let credit = read(&after, keys[5], 64);
    assert_eq!(read(&after, keys[0], 8), 1);
    assert_eq!(read(&after, keys[4], 64), 0);
    assert_eq!(credit, 28_142);
    assert_eq!(
        read(&after, keys[6], 64) - read(&initial, keys[6], 64),
        500_000
    );
    assert_eq!(
        read(&initial, keys[7], 64) - read(&after, keys[7], 64),
        credit
    );
    println!(
        "Raydium VM swap: 500000 WSOL units for {credit} USDC units, {} CU",
        result.compute_units_consumed
    );
    let replay = svm.process_instruction(&ix, &after);
    assert_eq!(
        replay.program_result,
        ProgramResult::Failure(ProgramError::InvalidInstructionData)
    );
    assert_eq!(replay.resulting_accounts, after);
    (svm, after)
}

#[test]
fn swap_collect_and_retire_in_the_same_vm() {
    let swap = fixture(include_str!("../../../tests/fixtures/vault-swap.json"));
    let collect = fixture(include_str!("../../../tests/fixtures/vault-collect.json"));
    let retire = fixture(include_str!("../../../tests/fixtures/vault-retire.json"));
    let market = keys(&swap);
    let [vault, source, destination, payer, spl]: [Address; 5] =
        keys(&retire).try_into().unwrap();
    let [authority, debit, payout, program, mint]: [Address; 5] =
        keys(&collect).try_into().unwrap();
    assert_eq!([vault, source, destination], [market[0], market[4], market[5]]);
    assert_eq!([authority, debit, program, mint], [vault, destination, spl, market[10]]);
    assert_eq!(spl, token::ID);
    assert_eq!(payer.to_string(), collect["recipient"].as_str().unwrap());
    assert_eq!(payer.to_string(), retire["recipient"].as_str().unwrap());

    // Existing recipient ATA with a small balance before the swap. Preserve all
    // accounts across instructions, including the actual output and PDA nonce.
    let prior = 41;
    let user = token::create_account_for_token_account(TokenAccount {
        mint,
        owner: payer,
        amount: prior,
        state: AccountState::Initialized,
        ..TokenAccount::default()
    });
    let (svm, traded) = run_swap(vec![
        (payer, Account::new(1_000_000_000, 0, &Address::default())),
        (payout, user),
    ]);
    let proceeds = read(&traded, debit, 64);
    assert_eq!(proceeds, 28_142);
    assert_eq!(read(&traded, payout, 64), prior);
    let withdrawal = Instruction::new_with_bytes(
        ID,
        &decode(&collect, "data"),
        vec![
            AccountMeta::new(vault, false),
            AccountMeta::new(debit, false),
            AccountMeta::new(payout, false),
            AccountMeta::new_readonly(spl, false),
            AccountMeta::new_readonly(mint, false),
        ],
    );
    let exit = Instruction::new_with_bytes(
        ID,
        &decode(&retire, "data"),
        vec![
            AccountMeta::new(vault, false),
            AccountMeta::new(source, false),
            AccountMeta::new(destination, false),
            AccountMeta::new(payer, true),
            AccountMeta::new_readonly(spl, false),
        ],
    );
    for ix in [&withdrawal, &exit] {
        check_wire_size_for_payer(std::slice::from_ref(ix), &payer);
    }
    let early_exit = svm.process_instruction(&exit, &traded);
    assert!(early_exit.raw_result.is_err());
    assert_eq!(early_exit.resulting_accounts, traded);
    let paid = svm.process_instruction(&withdrawal, &traded);
    assert_eq!(paid.raw_result, Ok(()));
    let collected = paid.resulting_accounts;
    assert_eq!(read(&collected, vault, 8), 2);
    assert_eq!(read(&collected, source, 64), 0);
    assert_eq!(read(&collected, destination, 64), 0);
    assert_eq!(read(&collected, payout, 64), prior + proceeds);
    let keep = svm.sysvars.rent.minimum_balance(16);
    let refund = lookup(&collected, vault).lamports
        + lookup(&collected, source).lamports
        + lookup(&collected, destination).lamports
        - keep;
    let closed = svm.process_instruction(&exit, &collected);
    assert_eq!(closed.raw_result, Ok(()));
    let retired = closed.resulting_accounts;
    let record = lookup(&retired, vault);
    assert_eq!(record.owner, ID);
    assert_eq!(record.data.len(), 16);
    assert_eq!(&record.data[..8], b"QAVVIEND");
    assert_eq!(read(&retired, vault, 8), 3);
    assert_eq!(record.lamports, keep);
    assert_eq!(lookup(&retired, source).lamports, 0);
    assert_eq!(lookup(&retired, destination).lamports, 0);
    assert_eq!(lookup(&retired, payer).lamports, 1_000_000_000 + refund);
    assert_eq!(read(&retired, payout, 64), prior + proceeds);
    let replay = svm.process_instruction(&exit, &retired);
    assert!(replay.raw_result.is_err());
    assert_eq!(replay.resulting_accounts, retired);
    println!("Full VM flow collected {proceeds} USDC units and returned {refund} lamports");
}
