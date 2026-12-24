//! The policy, verifying key and prepared key have no write path after activation.
//! Queueing consumes a nonce. Settlement consumes that queue item.
use pinocchio::{error::ProgramError as Error, Address, ProgramResult};
use solana_ml_dsa::ml_dsa_44::{PreparedVerifyingKey, Signature, VerifyingKey};
use solana_sha256_hasher::hashv;

// Fixture only. A production build would need a distinct ID and signing domain.
pub const ID: Address = Address::from_str_const("HVA8woqtGdvaDBy6ULphjnRfoWYCuLoKzQVdpKtjatBA");
pub const SEED: &[u8] = b"qavvi-guard-v1";
const QUEUE_DOMAIN: &[u8] = b"qavvi-guard-queue-v1";
const TAG: &[u8; 8] = b"QGUARD01";

const POLICY_END: usize = 128;
const KEY: usize = 160;
const SIGNATURE: usize = KEY + VerifyingKey::<false>::BYTE_LEN;
const END_SIG: usize = SIGNATURE + 2420;
const PREPARED: usize = END_SIG + 4;
pub const TOTAL: usize = PREPARED + PreparedVerifyingKey::<false>::BYTE_LEN;
pub const GROWTH: usize = 10_240;
pub const MIDDLE: usize = TOTAL - GROWTH;
pub const INITIAL: usize = MIDDLE - GROWTH;
const _: () = assert!(INITIAL == 3960 && PREPARED == 3896 && TOTAL == 24440);

const DAY: u64 = 86_400;
const MAX_NOTICE: u64 = 365 * DAY;
pub const MAX_TIME: u64 = 253_402_300_799;
const MAX_SLOTS: u64 = 150;

// Only use with pre-validated, fixed offsets.
pub fn number(bytes: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(bytes[offset..offset + 8].try_into().expect("fixed field"))
}

fn write(state: &mut [u8], offset: usize, value: u64) {
    state[offset..offset + 8].copy_from_slice(&value.to_le_bytes());
}

pub struct Identity {
    pub creator: Address,
    pub mint: Address,
    pub key_hash: [u8; 32],
    pub schedule: [u8; 24],
    pub bump: [u8; 1],
}

impl Identity {
    pub fn checked(
        guard: &Address,
        creator: Address,
        mint: Address,
        key_hash: [u8; 32],
        terms: &[u8],
    ) -> Result<Self, Error> {
        check_terms(terms)?;
        let schedule: [u8; 24] = terms.try_into().map_err(|_| Error::InvalidArgument)?;
        if key_hash == [0; 32]
            || creator == Address::default()
            || creator == mint
            || creator == *guard
        {
            return Err(Error::InvalidArgument);
        }
        let (expected, bump) = Address::try_find_program_address(
            &[SEED, creator.as_ref(), mint.as_ref(), &key_hash, &schedule],
            &ID,
        )
        .ok_or(Error::InvalidSeeds)?;
        if guard != &expected {
            return Err(Error::InvalidSeeds);
        }
        Ok(Self {
            creator,
            mint,
            key_hash,
            schedule,
            bump: [bump],
        })
    }

    pub fn from_state(guard: &Address, state: &[u8]) -> Result<Self, Error> {
        if !matches!(state.len(), INITIAL | MIDDLE | TOTAL) || &state[..8] != TAG {
            return Err(Error::InvalidAccountData);
        }
        check_terms(&state[104..POLICY_END])?;
        let nonce = number(state, 128);
        let pending = number(state, 136);
        let execute_after = number(state, 144);
        let next = number(state, 152);
        if (pending == 0) != (execute_after == 0)
            || pending > number(state, 120)
            || (pending > 0 && (execute_after < number(state, 104) || execute_after < next))
            || execute_after > MAX_TIME
            || next > MAX_TIME
            || (next != 0 && next < number(state, 104) + DAY)
            || (next == 0 && nonce != u64::from(pending > 0))
            || (next != 0 && nonce <= u64::from(pending > 0))
            || state[END_SIG..PREPARED] != [0; 4]
            || (state.len() != TOTAL && nonce != 0)
        {
            return Err(Error::InvalidAccountData);
        }
        let creator = Address::try_from(&state[8..40]).map_err(|_| Error::InvalidAccountData)?;
        let mint = Address::try_from(&state[40..72]).map_err(|_| Error::InvalidAccountData)?;
        let key_hash = state[72..104]
            .try_into()
            .map_err(|_| Error::InvalidAccountData)?;
        let id = Self::checked(guard, creator, mint, key_hash, &state[104..POLICY_END])?;
        if state.len() == TOTAL && hashv(&[&state[KEY..SIGNATURE]]).to_bytes() != id.key_hash {
            return Err(Error::InvalidAccountData);
        }
        Ok(id)
    }

    pub fn init(&self, state: &mut [u8]) -> ProgramResult {
        if state.len() != INITIAL {
            return Err(Error::InvalidAccountData);
        }
        state.fill(0);
        state[..8].copy_from_slice(TAG);
        state[8..40].copy_from_slice(self.creator.as_ref());
        state[40..72].copy_from_slice(self.mint.as_ref());
        state[72..104].copy_from_slice(&self.key_hash);
        state[104..POLICY_END].copy_from_slice(&self.schedule);
        Ok(())
    }

    // Check before the first resize while a creator can still repair incomplete
    // chunks. Recheck before deriving the prepared key on the last resize.
    pub fn check_key(&self, state: &[u8]) -> ProgramResult {
        let key = state.get(KEY..SIGNATURE).ok_or(Error::InvalidAccountData)?;
        if hashv(&[key]).to_bytes() != self.key_hash {
            return Err(Error::InvalidAccountData);
        }
        // Same degenerate-key screen as the vault pilot. This is not proof
        // of key possession. A successful signed queue proves possession.
        for row in key[32..].as_chunks::<320>().0 {
            if !row.as_chunks::<5>().0.iter().any(|part| {
                let c = u16::from_le_bytes([part[0], part[1]]) & 1023;
                (32..=991).contains(&c)
            }) {
                return Err(Error::InvalidAccountData);
            }
        }
        Ok(())
    }
}

pub fn check_terms(terms: &[u8]) -> ProgramResult {
    if terms.len() != 24
        || !(1..=MAX_TIME).contains(&number(terms, 0))
        || !(DAY..=MAX_NOTICE).contains(&number(terms, 8))
        || number(terms, 16) == 0
    {
        return Err(Error::InvalidInstructionData);
    }
    Ok(())
}

pub fn stage(state: &mut [u8], instruction: &[u8]) -> ProgramResult {
    let [op, lo, hi, chunk @ ..] = instruction else {
        return Err(Error::InvalidInstructionData);
    };
    let dst = match (*op, state.len()) {
        (1, INITIAL) => &mut state[KEY..SIGNATURE],
        (3, TOTAL) => &mut state[SIGNATURE..END_SIG],
        _ => return Err(Error::InvalidAccountData),
    };
    if !(1..=800).contains(&chunk.len()) {
        return Err(Error::InvalidInstructionData);
    }
    let offset = usize::from(u16::from_le_bytes([*lo, *hi]));
    dst.get_mut(offset..offset + chunk.len())
        .ok_or(Error::InvalidInstructionData)?
        .copy_from_slice(chunk);
    Ok(())
}

#[inline(never)]
pub fn prepare(state: &mut [u8]) -> ProgramResult {
    if state.len() != TOTAL {
        return Err(Error::InvalidAccountData);
    }
    let (prefix, prepared) = state.split_at_mut(PREPARED);
    let key = VerifyingKey::<false>::ref_from_bytes(&prefix[KEY..SIGNATURE])
        .map_err(|_| Error::InvalidAccountData)?;
    let out = PreparedVerifyingKey::<false>::mut_from_bytes(prepared)
        .map_err(|_| Error::InvalidAccountData)?;
    key.prepare_into(out);
    Ok(())
}

fn deadline(now: u64, delay: u64) -> Result<u64, Error> {
    now.checked_add(delay)
        .filter(|&t| t <= MAX_TIME)
        .ok_or(Error::ArithmeticOverflow)
}

fn check_expiry(until: u64, slot: u64) -> ProgramResult {
    if until < slot || until - slot > MAX_SLOTS {
        return Err(Error::InvalidInstructionData);
    }
    Ok(())
}

pub fn digest(guard: &Address, state: &[u8], data: &[u8]) -> [u8; 32] {
    hashv(&[
        QUEUE_DOMAIN,
        ID.as_ref(),
        guard.as_ref(),
        &state[8..POLICY_END],
        data,
    ])
    .to_bytes()
}

#[inline(never)]
pub fn queue(
    guard: &Address,
    state: &mut [u8],
    data: &[u8],
    slot: u64,
    now: u64,
    balance: u64,
) -> ProgramResult {
    if state.len() != TOTAL || data.len() != 25 || data[0] != 4 {
        return Err(Error::InvalidInstructionData);
    }
    let nonce = number(state, 128);
    let amount = number(data, 9);
    check_expiry(number(data, 17), slot)?;
    if number(data, 1) != nonce
        || amount == 0
        || amount > number(state, 120)
        || amount > balance
        || number(state, 136) != 0
    {
        return Err(Error::InvalidArgument);
    }
    let next = nonce.checked_add(1).ok_or(Error::ArithmeticOverflow)?;
    let ready = deadline(now, number(state, 112))?
        .max(number(state, 104))
        .max(number(state, 152));
    let signature = Signature::ref_from_bytes(&state[SIGNATURE..END_SIG])
        .map_err(|_| Error::InvalidInstructionData)?;
    let prepared = PreparedVerifyingKey::<false>::ref_from_bytes(&state[PREPARED..])
        .map_err(|_| Error::InvalidAccountData)?;
    prepared
        .verify(&digest(guard, state, data), signature)
        .map_err(|_| Error::MissingRequiredSignature)?;
    write(state, 128, next);
    write(state, 136, amount);
    write(state, 144, ready);
    state[SIGNATURE..END_SIG].fill(0);
    Ok(())
}

// Called before the transfer CPI. Any failure, including a post-transfer
// balance mismatch, reverts both the state change and the token movement.
pub fn take_pending(state: &mut [u8], data: &[u8], now: u64) -> Result<u64, Error> {
    if state.len() != TOTAL || data.len() != 9 || data[0] != 5 {
        return Err(Error::InvalidInstructionData);
    }
    let amount = number(state, 136);
    if amount == 0 || number(data, 1) != number(state, 128) || now < number(state, 144) {
        return Err(Error::InvalidArgument);
    }
    let next = deadline(now, DAY)?;
    write(state, 136, 0);
    write(state, 144, 0);
    write(state, 152, next);
    Ok(amount)
}

pub fn assert_lock(state: &[u8], data: &[u8], slot: u64, now: u64, balance: u64) -> ProgramResult {
    if state.len() != TOTAL || !matches!((data.first(), data.len()), (Some(6), 34) | (Some(7), 35))
    {
        return Err(Error::InvalidInstructionData);
    }
    let minimum = number(data, 1);
    let horizon = number(data, 9);
    let pending = number(state, 136);
    check_expiry(number(data, 17), slot)?;
    if minimum == 0
        || horizon == 0
        || horizon >= number(state, 112)
        || number(data, 25) != number(state, 128)
        || data[33] > 1
        || (data[33] == 1 && pending != 0)
        || pending > balance
    {
        return Err(Error::InvalidArgument);
    }
    // Any new release has a longer notice period than the requested
    // horizon. An existing queue must be deducted even at exact equality.
    let cutoff = deadline(now, horizon)?;
    let available = if number(state, 144) <= cutoff {
        balance - pending
    } else {
        balance
    };
    if available < minimum {
        return Err(Error::InsufficientFunds);
    }
    Ok(())
}
