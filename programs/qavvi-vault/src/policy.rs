//! Fixed, bounded ABI for one pilot pool. The digest is signed with pure
//! ML-DSA-44 (empty context). No caller-supplied program or CPI data.
use pinocchio::{error::ProgramError as Error, Address, ProgramResult};
use solana_ml_dsa::ml_dsa_44::{PreparedVerifyingKey, Signature, VerifyingKey};
use solana_sha256_hasher::hashv;

#[cfg(not(feature = "pilot"))]
pub const ID: Address = Address::from_str_const("DeHfaNPvmehX3FwqtEmXmsQcC7JQMLPYUn5UnJkBLQz3");
#[cfg(feature = "pilot")]
pub const ID: Address = Address::from_str_const(env!("QAVVI_PILOT_PROGRAM_ID"));
pub const DOMAIN: &[u8] = b"qavvi-vault-v1";
const GENESIS: Address = Address::from_str_const("5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
pub const RAYDIUM: Address =
    Address::from_str_const("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
const AUTH: Address = Address::from_str_const("GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL");
const CONFIG: Address = Address::from_str_const("BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP");
const POOL: Address = Address::from_str_const("47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4");
const INPUT: Address = Address::from_str_const("9tAoQUNB1wKnBSUyc6ukg2pWbeofZJVHxur2UaRBZNZc");
const OUTPUT: Address = Address::from_str_const("BArWLNarRzS7N1GCwBjNgVnC4866c8oJNRqhb5axf6y4");
const OBS: Address = Address::from_str_const("AwXcFysn5vntDyiGo9hXDhTMFSg2in7hxj8ED51oZgqo");
pub const WSOL: Address = Address::from_str_const("So11111111111111111111111111111111111111112");
pub const USDC: Address = Address::from_str_const("EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
pub const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");

pub const SWAP: u8 = 1;
pub const WITHDRAW: u8 = 2;
pub const EXIT: u8 = 4;
pub const TERMINAL: &[u8; 8] = b"QAVVIEND";
pub const TERMINAL_LEN: usize = 16;
pub const HEADER: usize = 33;
pub const TAG: &[u8; 8] = b"QAVVIV01";
pub const KEY_END: usize = 16 + VerifyingKey::<false>::BYTE_LEN;
pub const TOTAL: usize = KEY_END + PreparedVerifyingKey::<false>::BYTE_LEN;
pub const INITIAL: usize = TOTAL - 2 * 10240;
pub const MIDDLE: usize = TOTAL - 10240;
const MAX_IN: u64 = 1_000_000;
const WINDOW: u64 = 150;

pub fn derive(key: &[u8]) -> Result<(Address, [u8; 32], u8), Error> {
    if key.len() != KEY_END - 16 {
        return Err(Error::InvalidInstructionData);
    }
    let hash = hashv(&[key]).to_bytes();
    let (address, bump) =
        Address::try_find_program_address(&[DOMAIN, &hash], &ID).ok_or(Error::InvalidSeeds)?;
    Ok((address, hash, bump))
}

pub fn ata(owner: &Address, mint: &Address) -> Result<Address, Error> {
    Address::try_find_program_address(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA)
        .map(|pair| pair.0)
        .ok_or(Error::InvalidSeeds)
}

pub fn prepare(state: &mut [u8]) -> ProgramResult {
    if state.len() != TOTAL || &state[..8] != TAG || state[8..16] != [0; 8] {
        return Err(Error::InvalidAccountData);
    }
    let (prefix, prepared) = state.split_at_mut(KEY_END);
    let key = VerifyingKey::<false>::ref_from_bytes(&prefix[16..])
        .map_err(|_| Error::InvalidAccountData)?;
    let out = PreparedVerifyingKey::<false>::mut_from_bytes(prepared)
        .map_err(|_| Error::InvalidAccountData)?;
    key.prepare_into(out);
    Ok(())
}

pub fn raw(bytes: &[u8]) -> u64 {
    u64::from_le_bytes(bytes.try_into().expect("fixed-size field"))
}

pub struct Approval {
    pub key_hash: [u8; 32],
    pub bump: u8,
    pub amount: u64,
    pub floor: u64,
}

pub fn digest(header: &[u8], keys: &[Address]) -> [u8; 32] {
    let mut parts: [&[u8]; 17] = [&[]; 17];
    parts[0] = DOMAIN;
    parts[1] = GENESIS.as_ref();
    parts[2] = ID.as_ref();
    parts[3] = header;
    for (part, key) in parts[4..].iter_mut().zip(keys) {
        *part = key.as_ref();
    }
    hashv(&parts[..4 + keys.len()]).to_bytes()
}

// Verifies all bindings and consumes the nonce before giving the vault
// signing authority to a CPI. A rejected CPI rolls back the entire instruction.
pub fn approve(
    state: &mut [u8],
    keys: &[Address],
    data: &[u8],
    slot: u64,
) -> Result<Approval, Error> {
    if state.len() != TOTAL || &state[..8] != TAG {
        return Err(Error::InvalidAccountData);
    }
    if data.len() != HEADER + 2420 {
        return Err(Error::InvalidInstructionData);
    }
    let nonce = raw(&state[8..16]);
    let expiry = raw(&data[9..17]);
    let amount = raw(&data[17..25]);
    let floor = raw(&data[25..33]);
    if nonce != raw(&data[1..9])
        || expiry < slot
        || expiry - slot > WINDOW
        || (amount == 0) != (data[0] == EXIT)
    {
        return Err(Error::InvalidInstructionData);
    }
    let (vault, key_hash, bump) = derive(&state[16..KEY_END])?;
    let allowed = match data[0] {
        SWAP if amount <= MAX_IN && floor > 0 => {
            keys == [
                vault,
                AUTH,
                CONFIG,
                POOL,
                ata(&vault, &WSOL)?,
                ata(&vault, &USDC)?,
                INPUT,
                OUTPUT,
                TOKEN,
                WSOL,
                USDC,
                OBS,
                RAYDIUM,
            ]
        }
        WITHDRAW if floor == 0 && keys.len() == 5 => {
            let mint = keys[4];
            (mint == WSOL || mint == USDC)
                && keys[3] == TOKEN
                && keys[0] == vault
                && keys[1] == ata(&vault, &mint)?
                && keys[1] != keys[2]
        }
        EXIT if floor == 0 && keys.len() == 5 => {
            keys[0] == vault
                && keys[1] == ata(&vault, &WSOL)?
                && keys[2] == ata(&vault, &USDC)?
                && keys[4] == TOKEN
                && !keys[..3].contains(&keys[3])
                && keys[3] != TOKEN
        }
        _ => false,
    };
    if !allowed {
        return Err(Error::InvalidArgument);
    }
    let signature =
        Signature::ref_from_bytes(&data[HEADER..]).map_err(|_| Error::InvalidInstructionData)?;
    let prepared = PreparedVerifyingKey::<false>::ref_from_bytes(&state[KEY_END..])
        .map_err(|_| Error::InvalidAccountData)?;
    prepared
        .verify(&digest(&data[..HEADER], keys), signature)
        .map_err(|_| Error::MissingRequiredSignature)?;
    let next = nonce.checked_add(1).ok_or(Error::ArithmeticOverflow)?;
    state[8..16].copy_from_slice(&next.to_le_bytes());
    Ok(Approval {
        key_hash,
        bump,
        amount,
        floor,
    })
}
