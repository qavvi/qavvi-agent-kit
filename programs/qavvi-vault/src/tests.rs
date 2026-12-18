use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::str::FromStr;

struct Sample {
    keys: Vec<Address>,
    data: Vec<u8>,
    state: Vec<u8>,
    slot: u64,
}

fn fixture() -> Sample {
    sample(include_str!("../../../tests/fixtures/vault-swap.json"))
}

fn sample(raw: &str) -> Sample {
    let json: Value = serde_json::from_str(raw).unwrap();
    let keys: Vec<Address> = json["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| Address::from_str(s.as_str().unwrap()).unwrap())
        .collect();
    let decode = |name: &str| STANDARD.decode(json[name].as_str().unwrap()).unwrap();
    let key = decode("publicKey");
    let data = decode("data");
    let slot = json["slot"].as_u64().unwrap();
    assert_eq!(
        ID,
        Address::from_str(json["programId"].as_str().unwrap()).unwrap()
    );
    assert_eq!(derive(&key).unwrap().0, keys[0]);
    let hex: String = digest(&data[..HEADER], &keys)
        .iter()
        .map(|v| format!("{v:02x}"))
        .collect();
    assert_eq!(hex, json["digest"].as_str().unwrap());
    let mut state = vec![0; TOTAL];
    state[..8].copy_from_slice(TAG);
    state[16..KEY_END].copy_from_slice(&key);
    prepare(&mut state).unwrap();
    Sample {
        keys,
        data,
        state,
        slot,
    }
}

#[test]
fn exit_binds_both_empty_accounts_and_the_rent_recipient() {
    let Sample {
        keys,
        data,
        mut state,
        slot,
    } = sample(include_str!("../../../tests/fixtures/vault-exit.json"));
    for i in 0..keys.len() {
        let mut edited = keys.clone();
        edited[i] = Address::default();
        assert!(approve(&mut state, &edited, &data, slot).is_err());
    }
    for i in [0, 1, 2, 4] {
        let mut alias = keys.clone();
        alias[3] = alias[i];
        assert!(matches!(
            approve(&mut state, &alias, &data, slot),
            Err(Error::InvalidArgument)
        ));
    }
    for offset in [0, 1, 9, 17, 25, HEADER, data.len() - 1] {
        let mut changed = data.clone();
        changed[offset] ^= 1;
        assert!(approve(&mut state, &keys, &changed, slot).is_err());
    }
    assert!(approve(&mut state, &keys, &data, slot + 91).is_err());
    assert_eq!(raw(&state[8..16]), 0);
    let exit = approve(&mut state, &keys, &data, slot).unwrap();
    assert_eq!((exit.amount, exit.floor), (0, 0));
    assert_eq!(raw(&state[8..16]), 1);
    assert!(approve(&mut state, &keys, &data, slot).is_err());
}

#[test]
fn accepts_sdk_signature_once_and_checks_balance_deltas() {
    let Sample {
        keys,
        data,
        mut state,
        slot,
    } = fixture();
    let p = approve(&mut state, &keys, &data, slot).unwrap();
    assert_eq!(raw(&state[8..16]), 1);
    assert_eq!(p.amount, 500_000);
    assert_eq!(p.floor, 27_500);
    assert!(approve(&mut state, &keys, &data, slot).is_err());
    assert!(check_deltas(&p, p.amount, 0, 0, p.floor).is_ok());
    assert!(check_deltas(&p, p.amount + 1, 0, 0, p.floor).is_err());
    assert!(check_deltas(&p, p.amount, 0, 0, p.floor - 1).is_err());
    assert!(check_deltas(&p, p.amount, 0, 1, 0).is_err());
}

#[test]
fn rejects_expiry_wrong_accounts_and_signature_substitution() {
    let Sample {
        keys,
        data,
        mut state,
        slot,
    } = fixture();
    for i in 0..keys.len() {
        let mut changed = keys.clone();
        changed[i] = Address::default();
        assert!(approve(&mut state, &changed, &data, slot).is_err());
    }
    assert!(approve(&mut state, &keys, &data, slot + 91).is_err());
    assert!(approve(&mut state, &keys, &data, slot - 61).is_err());
    assert!(approve(&mut state, &keys, &data[..data.len() - 1], slot).is_err());
    for offset in [0, 1, 9, 17, 25, HEADER, data.len() - 1] {
        let mut changed = data.clone();
        changed[offset] ^= 1;
        assert!(approve(&mut state, &keys, &changed, slot).is_err());
    }
    let mut changed = data.clone();
    changed[17..25].copy_from_slice(&1_000_001u64.to_le_bytes());
    assert!(matches!(
        approve(&mut state, &keys, &changed, slot),
        Err(Error::InvalidArgument)
    ));
    assert_eq!(raw(&state[8..16]), 0);
}

#[test]
fn cannot_use_swap_approval_for_withdrawal_or_reinitialize() {
    let Sample {
        keys,
        mut data,
        mut state,
        slot,
    } = fixture();
    let accounts = [keys[0], keys[4], keys[6], TOKEN, WSOL];
    data[0] = WITHDRAW;
    data[25..33].fill(0);
    assert!(matches!(
        approve(&mut state, &accounts, &data, slot),
        Err(Error::MissingRequiredSignature)
    ));
    assert!(prepare(&mut state[..MIDDLE]).is_err());
    state[8] = 1;
    assert!(prepare(&mut state).is_err());
    assert!(process_instruction(&Address::default(), &mut [], &[]).is_err());
}
