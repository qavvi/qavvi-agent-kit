use super::state::*;
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::Value;
use std::str::FromStr;

const DAY: u64 = 86_400;
const NOW: u64 = 1_800_000_000;
const SLOT: u64 = 1_000;
const CAP: u64 = 5_000_000;
const BALANCE: u64 = CAP * 10;

// Public output from scripts/launch-guard-fixtures.mjs, reduced to instruction
// data. This independent copy keeps the host tests runnable without Node.
fn fixture() -> (Address, Vec<u8>, Vec<u8>) {
    let f: Value = serde_json::from_str(include_str!("queue.json")).unwrap();
    let addr = |key: &str| Address::from_str(f[key].as_str().unwrap()).unwrap();
    let guard = addr("guard");
    let data = |key: &str| -> Vec<Vec<u8>> {
        f[key]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| STANDARD.decode(v.as_str().unwrap()).unwrap())
            .collect()
    };
    let setup = data("setup");
    let mut queue = data("queue");
    let args = &setup[0];
    let id = Identity::checked(
        &guard,
        addr("creator"),
        addr("mint"),
        args[1..33].try_into().unwrap(),
        &args[33..],
    )
    .unwrap();
    let mut state = vec![0; INITIAL];
    id.init(&mut state).unwrap();
    for ix in &setup[1..] {
        if ix == &[2] {
            id.check_key(&state).unwrap();
            state.resize(state.len() + GROWTH, 0);
        } else {
            stage(&mut state, ix).unwrap();
        }
    }
    prepare(&mut state).unwrap();
    let request = queue.pop().unwrap();
    for ix in queue {
        stage(&mut state, &ix).unwrap();
    }
    Identity::from_state(&guard, &state).unwrap();
    (guard, state, request)
}

fn assertion(min: u64, horizon: u64, nonce: u64, strict: bool) -> Vec<u8> {
    let mut data = vec![6];
    for v in [min, horizon, SLOT + 150, nonce] {
        data.extend(v.to_le_bytes());
    }
    data.push(strict.into());
    data
}

fn release(expected: u64) -> Vec<u8> {
    let mut data = vec![5];
    data.extend(expected.to_le_bytes());
    data
}

#[test]
fn fixed_abi_and_bounds() {
    assert_eq!((INITIAL, MIDDLE, TOTAL), (3960, 14200, 24440));
    for (time, notice, cap, valid) in [
        (1u64, DAY, 1u64, true),
        (MAX_TIME, 365 * DAY, u64::MAX, true),
        (0, DAY, 1, false),
        (MAX_TIME + 1, DAY, 1, false),
        (1, DAY - 1, 1, false),
        (1, 365 * DAY + 1, 1, false),
        (1, DAY, 0, false),
    ] {
        let terms = [time, notice, cap].map(u64::to_le_bytes).concat();
        assert_eq!(check_terms(&terms).is_ok(), valid);
        assert!(check_terms(&terms[1..]).is_err());
    }
    assert!(process_instruction(&Address::default(), &mut [], &[0]).is_err());
    assert!(process_instruction(&ID, &mut [], &[6]).is_err());
}

#[test]
fn chunk_writes_cannot_cross_into_other_fields() {
    for (op, size, limit) in [(1, INITIAL, 1312u16), (3, TOTAL, 2420u16)] {
        let mut bytes = vec![0; size];
        let make = |offset: u16, len: usize| {
            let [lo, hi] = offset.to_le_bytes();
            let mut ix = vec![op, lo, hi];
            ix.resize(len + 3, 42);
            ix
        };
        for (o, n) in [(0, 0), (0, 801), (limit, 1), (limit - 1, 2), (65535, 1)] {
            assert!(stage(&mut bytes, &make(o, n)).is_err());
            assert!(bytes.iter().all(|&x| x == 0));
        }
        stage(&mut bytes, &make(limit - 1, 1)).unwrap();
        assert!(stage(&mut vec![0; MIDDLE], &make(0, 1)).is_err());
        assert!(stage(
            &mut vec![0; if size == INITIAL { TOTAL } else { INITIAL }],
            &make(0, 1)
        )
        .is_err());
    }
}

#[test]
fn signed_queue_respects_cliff_nonce_cap_and_single_execution() {
    let (guard, mut state, request) = fixture();
    queue(&guard, &mut state, &request, SLOT, NOW, BALANCE).unwrap();
    assert!(state[1472..3892].iter().all(|&x| x == 0));
    assert_eq!(number(&state, 128), 1);
    assert_eq!(number(&state, 136), CAP);
    let cliff = NOW + DAY * 2;
    assert_eq!(number(&state, 144), cliff);
    Identity::from_state(&guard, &state).unwrap();
    assert!(queue(&guard, &mut state, &request, SLOT, NOW, BALANCE).is_err());
    assert!(take_pending(&mut state, &release(1), cliff - 1).is_err());
    assert!(take_pending(&mut state, &release(0), cliff).is_err());
    assert_eq!(take_pending(&mut state, &release(1), cliff).unwrap(), CAP);
    assert!(take_pending(&mut state, &release(1), cliff).is_err());
    assert_eq!(number(&state, 152), cliff + DAY);
    assert_eq!(number(&state, 136), 0);
    assert_eq!(number(&state, 144), 0);
    Identity::from_state(&guard, &state).unwrap();
    assert!(queue(&guard, &mut state, &request, SLOT, NOW, BALANCE).is_err());
}

#[test]
fn signed_queue_binds_creator_mint_schedule_guard_request_and_signature() {
    let (guard, initial, request) = fixture();
    for offset in [8, 40, 72, 104, 112, 120, 1472, 3891] {
        let mut state = initial.clone();
        state[offset] ^= 2;
        let before = state.clone();
        assert!(queue(&guard, &mut state, &request, SLOT, NOW, BALANCE).is_err());
        assert_eq!(state, before);
    }
    let mut state = initial;
    for offset in [0, 1, 9, 17] {
        let mut changed = request.clone();
        changed[offset] ^= 2;
        assert!(queue(&guard, &mut state, &changed, SLOT, NOW, BALANCE).is_err());
    }
    assert!(queue(
        &Address::default(),
        &mut state,
        &request,
        SLOT,
        NOW,
        BALANCE
    )
    .is_err());
    assert!(queue(&guard, &mut state, &request, SLOT - 1, NOW, BALANCE).is_err());
    assert!(queue(&guard, &mut state, &request, SLOT + 151, NOW, BALANCE).is_err());
    assert!(queue(&guard, &mut state, &request, SLOT, NOW, CAP - 1).is_err());
    assert!(queue(&guard, &mut state, &request, SLOT, MAX_TIME, BALANCE).is_err());
    queue(
        &guard,
        &mut state,
        &request,
        SLOT + 150,
        NOW + 2 * DAY,
        BALANCE,
    )
    .unwrap();
    assert_eq!(number(&state, 144), NOW + 3 * DAY);
}

#[test]
fn buyer_cutoff_is_inclusive_and_strict_mode_rejects_every_pending_release() {
    let (guard, mut state, request) = fixture();
    let sale = assertion(BALANCE, DAY - 1, 0, true);
    assert_lock(&state, &sale, SLOT, NOW, BALANCE).unwrap();
    let mut bilateral = sale.clone();
    bilateral[0] = 7;
    assert!(assert_lock(&state, &bilateral, SLOT, NOW, BALANCE).is_err());
    bilateral.push(6);
    assert_lock(&state, &bilateral, SLOT, NOW, BALANCE).unwrap();
    bilateral.push(0);
    assert!(assert_lock(&state, &bilateral, SLOT, NOW, BALANCE).is_err());
    for invalid in [
        assertion(0, 1, 0, false),
        assertion(1, 0, 0, false),
        assertion(1, DAY, 0, false),
    ] {
        assert!(assert_lock(&state, &invalid, SLOT, NOW, BALANCE).is_err());
    }
    assert!(assert_lock(&state, &sale, SLOT + 151, NOW, BALANCE).is_err());
    assert!(assert_lock(&state, &sale, SLOT - 1, NOW, BALANCE).is_err());
    assert!(assert_lock(&state, &sale, SLOT, MAX_TIME, BALANCE).is_err());
    queue(&guard, &mut state, &request, SLOT, NOW, BALANCE).unwrap();
    assert!(assert_lock(&state, &sale, SLOT, NOW, BALANCE).is_err());
    let cutoff = NOW + 2 * DAY;
    for now in [cutoff - 10, cutoff - 9, cutoff, cutoff + 1] {
        for min in [1, BALANCE - CAP, BALANCE - CAP + 1, BALANCE] {
            let ok = assert_lock(&state, &assertion(min, 9, 1, false), SLOT, now, BALANCE).is_ok();
            assert_eq!(ok, now + 9 < cutoff || min <= BALANCE - CAP);
            assert!(assert_lock(&state, &assertion(min, 9, 1, true), SLOT, now, BALANCE).is_err());
        }
    }
}

#[test]
fn invalid_header_key_and_pending_fields_fail_closed() {
    let (guard, mut state, request) = fixture();
    for i in [0, 8, 40, 72, 104, 112, 120, 128, 136, 144, 152, 160, 3892] {
        state[i] ^= 1;
        assert!(Identity::from_state(&guard, &state).is_err());
        state[i] ^= 1;
    }
    queue(&guard, &mut state, &request, SLOT, NOW, BALANCE).unwrap();
    state[136..144].copy_from_slice(&(CAP + 1).to_le_bytes());
    assert!(Identity::from_state(&guard, &state).is_err());
}
