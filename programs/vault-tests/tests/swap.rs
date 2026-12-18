//! Run Raydium's hash-pinned executable against a frozen public pool. No RPC,
//! wallet, private key, or transaction submission occurs inside the VM.
mod common;

use common::*;
use mollusk_svm::{program::create_program_account_loader_v3, result::ProgramResult};
use mollusk_svm_programs_token::token;
use serde_json::Value;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_program_error::ProgramError;
use std::str::FromStr;

fn read(accounts: &[(Address, Account)], key: Address, offset: usize) -> u64 {
    let bytes = &accounts.iter().find(|(k, _)| *k == key).unwrap().1.data;
    u64::from_le_bytes(bytes[offset..offset + 8].try_into().unwrap())
}

#[test]
fn raydium_swap_with_signed_floor() {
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
    for (k, value) in snapshot["accounts"].as_object().unwrap() {
        let addr = Address::from_str(k).unwrap();
        let mut account = Account::default();
        account.owner = Address::from_str(value["owner"].as_str().unwrap()).unwrap();
        account.lamports = value["lamports"].as_u64().unwrap();
        account.data = decode(value, "data");
        initial.push((addr, account));
    }
    // Synthetic user accounts. WSOL requires the native reserve in lamports.
    for (idx, mint, amt) in [(4, 9, 1_000_000u64), (5, 10, 0u64)] {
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
    assert_eq!(read(&after, keys[4], 64), 500_000);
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
}
