//! Only local test account state and published test signatures are used.
mod common;

use common::*;
use mollusk_svm::result::ProgramResult;
use mollusk_svm_programs_token::token;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_program_error::ProgramError;
use spl_token_interface::state::{Account as TokenAccount, AccountState, Mint};
use std::str::FromStr;

fn token_account(mint: Address, owner: Address, amount: u64) -> Account {
    token::create_account_for_token_account(TokenAccount {
        mint,
        owner,
        amount,
        state: AccountState::Initialized,
        ..TokenAccount::default()
    })
}

fn read_u64(accounts: &[(Address, Account)], key: Address, offset: usize) -> u64 {
    let data = &accounts.iter().find(|(k, _)| *k == key).unwrap().1.data;
    u64::from_le_bytes(data[offset..offset + 8].try_into().unwrap())
}

#[test]
fn registered_vault_withdrawal_and_replay_protection() {
    let f = fixture(include_str!("../../../tests/fixtures/vault-withdraw.json"));
    let [vault, source, destination, spl, mint]: [Address; 5] = keys(&f).try_into().unwrap();
    let recipient = Address::from_str(f["recipient"].as_str().unwrap()).unwrap();
    let (mut svm, account) = register();
    assert_eq!(&account.data[16..1328], decode(&f, "publicKey").as_slice());
    assert_eq!(spl, token::ID);
    let mint_account = token::create_account_for_mint(Mint {
        is_initialized: true,
        supply: 100_000,
        decimals: 6,
        ..Mint::default()
    });
    let initial = vec![
        (vault, account),
        (source, token_account(mint, vault, 20_000)),
        (destination, token_account(mint, recipient, 100)),
        token::keyed_account(),
        (mint, mint_account),
    ];
    let ix = Instruction::new_with_bytes(
        ID,
        &decode(&f, "data"),
        vec![
            AccountMeta::new(vault, false),
            AccountMeta::new(source, false),
            AccountMeta::new(destination, false),
            AccountMeta::new_readonly(spl, false),
            AccountMeta::new_readonly(mint, false),
        ],
    );
    check_wire_size(std::slice::from_ref(&ix));

    // A changed amount must fail before the SPL transfer.
    let mut edited = ix.clone();
    edited.data[17] ^= 1;
    let invalid = svm.process_instruction(&edited, &initial);
    assert_eq!(
        invalid.program_result,
        ProgramResult::Failure(ProgramError::MissingRequiredSignature)
    );
    assert_eq!(invalid.resulting_accounts, initial);

    // Force TransferChecked to fail *after* nonce consumption. The Solana
    // runtime must undo that write as well as every token balance change.
    let mut empty = initial.clone();
    empty[1].1 = token_account(mint, vault, 0);
    let bounced = svm.process_instruction(&ix, &empty);
    assert!(bounced.raw_result.is_err());
    assert_eq!(bounced.resulting_accounts, empty);

    let paid = svm.process_instruction(&ix, &initial);
    assert_eq!(paid.raw_result, Ok(()));
    println!("withdrawal cost: {} CU", paid.compute_units_consumed);
    let after = paid.resulting_accounts;
    assert_eq!(read_u64(&after, vault, 8), 1);
    assert_eq!(read_u64(&after, source, 64), 5_000);
    assert_eq!(read_u64(&after, destination, 64), 15_100);

    let replay = svm.process_instruction(&ix, &after);
    assert_eq!(
        replay.program_result,
        ProgramResult::Failure(ProgramError::InvalidInstructionData)
    );
    assert_eq!(replay.resulting_accounts, after);
    svm.warp_to_slot(1091);
    let expired = svm.process_instruction(&ix, &initial);
    assert_eq!(
        expired.program_result,
        ProgramResult::Failure(ProgramError::InvalidInstructionData)
    );
    assert_eq!(expired.resulting_accounts, initial);
}
