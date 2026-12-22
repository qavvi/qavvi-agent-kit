//! Challenge 9: SPHINCS+ the Hard Way.
//!
//! An SLH-DSA-SHA2-128s verifier. The 7,856-byte signature does not fit in a transaction,
//! so it is uploaded with `write` into a buffer PDA `["sig", owner]` whose data is exactly
//! the signature, and `verify` checks it from there in one instruction.
//!
//! Instructions (Anchor discriminators, sha256("global:<name>")[..8]):
//!   prove(nonce: [u8; 32])                        no accounts; return data sha256(nonce || OWNER)
//!   write(offset: u32, data: rest)                0 owner (signer, writable), 1 buffer (writable), 2 system program
//!   verify(public_key: [u8; 32], message: [u8; 32])  0 buffer (read-only)
//!
//! Qavvi devnet program adapted from the official starter.
//!
//! Unaudited. Written for a devnet exercise.

#![no_std]

pub mod slh;

use pinocchio::{
    address::declare_id,
    cpi::{set_return_data, Seed, Signer},
    error::ProgramError,
    no_allocator, nostd_panic_handler, program_entrypoint,
    sysvars::{get_sysvar, rent::RENT_ID},
    AccountView, Address, ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, CreateAccount, Transfer};
use solana_sha256_hasher::hashv;

declare_id!("3d5BcY6LaZMAsFvntnmpzhzHFpy24z8R7n7e6phd1Cob");

/// Public challenge builder address compiled into the
/// program. `prove` answers with it.
pub const OWNER: Address = Address::from_str_const("96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH");

pub const SIG_SEED: &[u8] = b"sig";

pub const PROVE: [u8; 8] = [0x34, 0xf6, 0x1a, 0xa1, 0xd3, 0xaa, 0x56, 0xd7];
pub const WRITE: [u8; 8] = [0xeb, 0x74, 0x5b, 0xc8, 0xce, 0xaa, 0x90, 0x78];
pub const VERIFY: [u8; 8] = [0x85, 0xa1, 0x8d, 0x30, 0x78, 0xc6, 0x58, 0x96];

const SYSTEM_PROGRAM_ID: Address = Address::new_from_array([0; 32]);

#[repr(u32)]
pub enum SphincsError {
    /// The buffer does not hold a valid signature for this key and message.
    InvalidSignature = 1,
    /// `offset + data.len()` runs past the 7,856-byte buffer.
    WriteOutOfBounds = 2,
    /// The buffer is not this program's 7,856-byte account.
    BadBuffer = 3,
}

impl From<SphincsError> for ProgramError {
    fn from(e: SphincsError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

program_entrypoint!(process_instruction, 3);
no_allocator!();
nostd_panic_handler!();

pub fn process_instruction(program_id: &Address, accounts: &mut [AccountView], data: &[u8]) -> ProgramResult {
    if data.len() < 8 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let (tag, args) = data.split_at(8);
    match tag {
        t if t == VERIFY => verify(program_id, accounts, args),
        t if t == WRITE => write(program_id, accounts, args),
        t if t == PROVE => prove(args),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

/// Return data = sha256(nonce || OWNER).
fn prove(args: &[u8]) -> ProgramResult {
    let nonce: &[u8; 32] = args.try_into().map_err(|_| ProgramError::InvalidInstructionData)?;
    let digest = hashv(&[nonce, OWNER.as_ref()]).to_bytes();
    set_return_data(&digest);
    Ok(())
}

fn verify(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let [buffer, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if args.len() != 64 {
        return Err(ProgramError::InvalidInstructionData);
    }
    if !buffer.owned_by(program_id) || buffer.data_len() != slh::SIG_BYTES {
        return Err(SphincsError::BadBuffer.into());
    }
    let mut public_key = [0u8; 32];
    public_key.copy_from_slice(&args[..32]);
    let message = &args[32..64];
    let sig = buffer.try_borrow()?;
    if slh::verify(&public_key, message, &sig) {
        Ok(())
    } else {
        Err(SphincsError::InvalidSignature.into())
    }
}

fn write(program_id: &Address, accounts: &mut [AccountView], args: &[u8]) -> ProgramResult {
    let [owner, buffer, system_program, ..] = accounts else {
        return Err(ProgramError::NotEnoughAccountKeys);
    };
    if args.len() < 4 {
        return Err(ProgramError::InvalidInstructionData);
    }
    let offset = u32::from_le_bytes([args[0], args[1], args[2], args[3]]) as usize;
    let chunk = &args[4..];
    let end = offset.checked_add(chunk.len()).ok_or(SphincsError::WriteOutOfBounds)?;
    if end > slh::SIG_BYTES {
        return Err(SphincsError::WriteOutOfBounds.into());
    }
    if !owner.is_signer() {
        return Err(ProgramError::MissingRequiredSignature);
    }
    if !owner.is_writable() || !buffer.is_writable() {
        return Err(ProgramError::InvalidArgument);
    }
    if system_program.address() != &SYSTEM_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }

    // The buffer must be the canonical PDA ["sig", owner]. The data is the signature and
    // nothing else, so the bump is found again on every write (write is not scored).
    let bump = canonical_bump(program_id, owner.address(), buffer.address())?;

    if !buffer.owned_by(program_id) {
        create_buffer(program_id, owner, buffer, bump)?;
    } else if buffer.data_len() != slh::SIG_BYTES {
        return Err(SphincsError::BadBuffer.into());
    }

    let mut d = buffer.try_borrow_mut()?;
    d[offset..end].copy_from_slice(chunk);
    Ok(())
}

/// Create the buffer at its full size, 7,856 bytes, owned by this program.
fn create_buffer(program_id: &Address, owner: &AccountView, buffer: &AccountView, bump: u8) -> ProgramResult {
    let bump_seed = [bump];
    let seeds = [Seed::from(SIG_SEED), Seed::from(owner.address().as_ref()), Seed::from(&bump_seed)];
    let signer = [Signer::from(&seeds)];
    let rent = minimum_balance(slh::SIG_BYTES)?;
    if buffer.lamports() == 0 {
        CreateAccount { from: owner, to: buffer, lamports: rent, space: slh::SIG_BYTES as u64, owner: program_id }
            .invoke_signed(&signer)
    } else {
        // Someone sent lamports to the address first: CreateAccount refuses a funded
        // account, so top up, allocate and assign.
        if !buffer.owned_by(&SYSTEM_PROGRAM_ID) || !buffer.is_data_empty() {
            return Err(ProgramError::IllegalOwner);
        }
        let top = rent.saturating_sub(buffer.lamports());
        if top > 0 {
            Transfer { from: owner, to: buffer, lamports: top }.invoke()?;
        }
        Allocate { account: buffer, space: slh::SIG_BYTES as u64 }.invoke_signed(&signer)?;
        Assign { account: buffer, owner: program_id }.invoke_signed(&signer)
    }
}

fn canonical_bump(program_id: &Address, owner: &Address, expected: &Address) -> Result<u8, ProgramError> {
    let (address, bump) = Address::find_program_address(&[SIG_SEED, owner.as_ref()], program_id);
    if &address != expected { return Err(ProgramError::InvalidSeeds); }
    Ok(bump)
}

/// Rent-exempt minimum for `len` bytes, read from the Rent sysvar.
fn minimum_balance(len: usize) -> Result<u64, ProgramError> {
    let mut raw = [0u8; 16];
    get_sysvar(&mut raw, &RENT_ID, 0)?;
    let rate = u64::from_le_bytes([raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7]]);
    let threshold = u64::from_le_bytes([raw[8], raw[9], raw[10], raw[11], raw[12], raw[13], raw[14], raw[15]]);
    let base = (128 + len as u64).checked_mul(rate).ok_or(ProgramError::ArithmeticOverflow)?;
    match threshold {
        0x3ff0_0000_0000_0000 => Ok(base),
        0x4000_0000_0000_0000 => base.checked_mul(2).ok_or(ProgramError::ArithmeticOverflow),
        _ => Ok((base as f64 * f64::from_bits(threshold)) as u64),
    }
}
