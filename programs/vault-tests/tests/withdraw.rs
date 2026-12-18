//! Only local test account state and published test signatures are used.
mod common;

use common::*;
use mollusk_svm::program::keyed_account_for_system_program;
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
fn signed_exit_reclaims_rent_and_retires_the_pda() {
    let f = fixture(include_str!("../../../tests/fixtures/vault-exit.json"));
    let [vault, wsol, usdc, recipient, spl]: [Address; 5] = keys(&f).try_into().unwrap();
    let swap = fixture(include_str!("../../../tests/fixtures/vault-swap.json"));
    let swap_keys = keys(&swap);
    let (svm, account) = register();
    assert_eq!(spl, token::ID);
    assert_eq!([vault, wsol, usdc], [swap_keys[0], swap_keys[4], swap_keys[5]]);
    assert_eq!(recipient.to_string(), f["recipient"].as_str().unwrap());
    assert_eq!(&account.data[16..1328], decode(&f, "publicKey").as_slice());

    let system = keyed_account_for_system_program();
    let rent = svm.sysvars.rent.minimum_balance(165);
    let keep = svm.sysvars.rent.minimum_balance(16);
    let refund = account.lamports + 2 * rent - keep;
    let mut wrapped = token_account(swap_keys[9], vault, 0);
    wrapped.lamports = rent;
    wrapped.data[109..113].copy_from_slice(&1u32.to_le_bytes());
    wrapped.data[113..121].copy_from_slice(&rent.to_le_bytes());
    let mut stable = token_account(swap_keys[10], vault, 0);
    stable.lamports = rent;
    let initial = vec![
        (vault, account),
        (wsol, wrapped),
        (usdc, stable),
        (recipient, Account::new(1_000_000_000, 0, &system.0)),
        token::keyed_account(),
    ];
    let ix = Instruction::new_with_bytes(
        ID,
        &decode(&f, "data"),
        vec![
            AccountMeta::new(vault, false),
            AccountMeta::new(wsol, false),
            AccountMeta::new(usdc, false),
            AccountMeta::new(recipient, true),
            AccountMeta::new_readonly(spl, false),
        ],
    );
    check_wire_size_for_payer(std::slice::from_ref(&ix), &recipient);

    // Both token balances must be zero, even though SPL permits a nonempty
    // native account to be closed. Failure must preserve all account state.
    for index in [1, 2] {
        let mut funded = initial.clone();
        funded[index].1.data[64..72].copy_from_slice(&1u64.to_le_bytes());
        if index == 1 {
            funded[index].1.lamports += 1;
        }
        let blocked = svm.process_instruction(&ix, &funded);
        assert!(blocked.raw_result.is_err());
        assert_eq!(blocked.resulting_accounts, funded);
    }
    let mut unsigned = ix.clone();
    unsigned.accounts[3].is_signer = false;
    let rejected = svm.process_instruction(&unsigned, &initial);
    assert!(rejected.raw_result.is_err());
    assert_eq!(rejected.resulting_accounts, initial);
    let mut data_account = initial.clone();
    data_account[3].1.data = vec![0; 80];
    let rejected = svm.process_instruction(&ix, &data_account);
    assert!(rejected.raw_result.is_err());
    assert_eq!(rejected.resulting_accounts, data_account);

    let closed = svm.process_instruction(&ix, &initial);
    assert_eq!(closed.raw_result, Ok(()));
    println!("exit cost: {} CU", closed.compute_units_consumed);
    let after = closed.resulting_accounts;
    assert_eq!(after[0].0, vault);
    assert_eq!(after[0].1.owner, ID);
    assert_eq!(after[0].1.data.len(), 16);
    assert_eq!(&after[0].1.data[..8], b"QAVVIEND");
    assert_eq!(read_u64(&after, vault, 8), 1);
    assert_eq!(after[0].1.lamports, keep);
    assert_eq!(after[1].1.lamports, 0);
    assert_eq!(after[2].1.lamports, 0);
    assert_eq!(after[3].1.lamports, 1_000_000_000 + refund);

    // Even re-created ATAs cannot bring this public key back into service.
    let mut retired = initial.clone();
    retired[0] = after[0].clone();
    retired.push(system);
    let mut init_data = vec![0];
    init_data.extend_from_slice(&decode(&f, "publicKey"));
    let init = Instruction::new_with_bytes(
        ID,
        &init_data,
        vec![
            AccountMeta::new(recipient, true),
            AccountMeta::new(vault, false),
            AccountMeta::new_readonly(Address::default(), false),
        ],
    );
    let grow = Instruction::new_with_bytes(ID, &[3], vec![AccountMeta::new(vault, false)]);
    for action in [ix, init, grow] {
        let rejected = svm.process_instruction(&action, &retired);
        assert!(rejected.raw_result.is_err());
        assert_eq!(rejected.resulting_accounts, retired);
    }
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
