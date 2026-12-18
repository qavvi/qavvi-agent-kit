//! Offline registration with the compiled vault and Mollusk's system program.
use base64::{engine::general_purpose::STANDARD, Engine};
use mollusk_svm::{program::keyed_account_for_system_program, Mollusk};
use mollusk_svm_programs_token::token;
use serde_json::Value;
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_message::v1;
use std::str::FromStr;

pub const ID: Address = Address::from_str_const(match option_env!("QAVVI_TEST_PROGRAM_ID") {
    Some(id) => id,
    None => "DeHfaNPvmehX3FwqtEmXmsQcC7JQMLPYUn5UnJkBLQz3",
});
const PAYER: Address = Address::new_from_array([9; 32]);
const MAX_CU: u64 = 1_400_000;

pub fn fixture(raw: &str) -> Value {
    let f: Value = serde_json::from_str(raw).unwrap();
    assert_eq!(f["programId"], ID.to_string());
    assert_eq!(f["slot"], 1000);
    f
}

pub fn keys(f: &Value) -> Vec<Address> {
    f["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|k| Address::from_str(k.as_str().unwrap()).unwrap())
        .collect()
}

pub fn decode(f: &Value, field: &str) -> Vec<u8> {
    STANDARD.decode(f[field].as_str().unwrap()).unwrap()
}

// Mollusk executes instructions directly. Independently check that the
// transaction fits a 4 KiB v1 envelope including its fee payer signature.
pub fn check_wire_size(ixs: &[Instruction]) {
    check_wire_size_for_payer(ixs, &PAYER);
}

pub fn check_wire_size_for_payer(ixs: &[Instruction], payer: &Address) {
    let msg = v1::Message::try_compile_with_config(
        payer,
        ixs,
        Default::default(),
        v1::TransactionConfig::empty()
            .with_compute_unit_limit(MAX_CU as u32)
            .with_loaded_accounts_data_size_limit(16_777_216)
            .with_priority_fee(10_000),
    )
    .unwrap();
    assert_eq!(msg.header.num_required_signatures, 1);
    let bytes = msg.serialize().len() + 64;
    assert!(bytes <= 4096, "v1 transaction too large: {bytes}");
    println!("v1 transaction size: {bytes} bytes");
}

pub fn register() -> (Mollusk, Account) {
    let f = fixture(include_str!("../../../../tests/fixtures/vault-swap.json"));
    let vault = keys(&f)[0];
    let public_key = decode(&f, "publicKey");
    let mut svm = Mollusk::new(&ID, "qavvi_vault");
    svm.compute_budget.compute_unit_limit = MAX_CU;
    svm.warp_to_slot(1000);
    token::add_program(&mut svm);

    let system = keyed_account_for_system_program();
    let accounts = vec![
        (PAYER, Account::new(1_000_000_000, 0, &system.0)),
        (vault, Account::default()),
        system,
    ];
    let mut data = vec![0];
    data.extend_from_slice(&public_key);
    let init = Instruction::new_with_bytes(
        ID,
        &data,
        vec![
            AccountMeta::new(PAYER, true),
            AccountMeta::new(vault, false),
            AccountMeta::new_readonly(Address::default(), false),
        ],
    );
    let grow = Instruction::new_with_bytes(ID, &[3], vec![AccountMeta::new(vault, false)]);
    let registration = [init.clone(), grow.clone(), grow.clone()];
    check_wire_size(&registration);
    let result = svm.process_transaction_instructions(&registration, &accounts, Some(&PAYER));
    assert_eq!(result.raw_result, Ok(()));
    assert!(result.compute_units_consumed <= MAX_CU);
    println!("registration cost: {} CU", result.compute_units_consumed);
    let stored = &result
        .resulting_accounts
        .iter()
        .find(|(key, _)| *key == vault)
        .unwrap()
        .1;
    assert_eq!(stored.owner, ID);
    assert_eq!(stored.data.len(), 21_872);
    assert_eq!(stored.lamports, svm.sysvars.rent.minimum_balance(21_872));
    assert_eq!(&stored.data[..8], b"QAVVIV01");
    assert_eq!(&stored.data[8..16], &[0; 8]);
    assert_eq!(&stored.data[16..1328], public_key.as_slice());

    for ix in [init, grow] {
        let rejected =
            svm.process_transaction_instructions(&[ix], &result.resulting_accounts, Some(&PAYER));
        assert!(rejected.raw_result.is_err());
        assert_eq!(rejected.resulting_accounts, result.resulting_accounts);
    }
    (svm, stored.clone())
}
