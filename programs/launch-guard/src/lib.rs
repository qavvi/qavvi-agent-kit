//! Launch Guard experimental VM program. Its only spending instruction
//! executes an existing, time-matured authorization to the creator's ATA.
#![cfg_attr(target_os = "solana", no_std)]

mod metadata;
mod state;
mod token;

use pinocchio::{
    cpi::{Seed, Signer},
    error::ProgramError as Error,
    sysvars::{clock::Clock, Sysvar},
    AccountView as Account, Address, ProgramResult, Resize,
};
use pinocchio_system::instructions::CreateAccountAllowPrefund;
use state::{Identity, GROWTH, ID, INITIAL, MIDDLE, SEED, TOTAL};

#[cfg(target_os = "solana")]
pinocchio::program_entrypoint!(process_instruction);
#[cfg(target_os = "solana")]
pinocchio::no_allocator!();
#[cfg(target_os = "solana")]
pinocchio::nostd_panic_handler!();

#[inline(never)]
fn initialize(
    creator: &Account,
    guard: &mut Account,
    mint: &Account,
    system: &Account,
    args: &[u8],
) -> ProgramResult {
    if !creator.is_signer()
        || !creator.is_writable()
        || !guard.is_writable()
        || guard.is_signer()
        || !guard.is_data_empty()
        || !guard.owned_by(&pinocchio_system::ID)
        || system.address() != &pinocchio_system::ID
        || args.len() != 56
    {
        return Err(Error::InvalidArgument);
    }
    token::check_mint(mint)?;
    let (hash, terms) = args.split_at(32);
    let id = Identity::checked(
        guard.address(),
        *creator.address(),
        *mint.address(),
        hash.try_into().map_err(|_| Error::InvalidInstructionData)?,
        terms,
    )?;
    let seeds = [
        Seed::from(SEED),
        Seed::from(id.creator.as_ref()),
        Seed::from(id.mint.as_ref()),
        Seed::from(&id.key_hash),
        Seed::from(&id.schedule),
        Seed::from(&id.bump),
    ];
    // Cover the final rent requirement now. Per-instruction growth is 10 KiB.
    let mut create =
        CreateAccountAllowPrefund::with_minimum_balance(creator, guard, TOTAL as u64, &ID, None)?;
    create.space = INITIAL as u64;
    create.invoke_signed(&[Signer::from(&seeds)])?;
    if !guard.owned_by(&ID) {
        return Err(Error::InvalidAccountData);
    }
    id.init(&mut guard.try_borrow_mut()?)
}

fn identity(guard: &Account, write: bool, creator: Option<&Account>) -> Result<Identity, Error> {
    if !guard.owned_by(&ID)
        || guard.is_signer()
        || guard.executable()
        || (write && !guard.is_writable())
    {
        return Err(Error::InvalidAccountData);
    }
    let id = Identity::from_state(guard.address(), &guard.try_borrow()?)?;
    if let Some(signer) = creator {
        if !signer.is_signer() || signer.address() != &id.creator {
            return Err(Error::MissingRequiredSignature);
        }
    }
    Ok(id)
}

fn grow(guard: &mut Account, id: &Identity) -> ProgramResult {
    if !matches!(guard.data_len(), INITIAL | MIDDLE) {
        return Err(Error::InvalidAccountData);
    }
    id.check_key(&guard.try_borrow()?)?;
    guard.resize(guard.data_len() + GROWTH)?;
    if guard.data_len() == TOTAL {
        state::prepare(&mut guard.try_borrow_mut()?)?;
    }
    Ok(())
}

fn clock() -> Result<(u64, u64), Error> {
    let clock = Clock::get()?;
    if !(1..=state::MAX_TIME as i64).contains(&clock.unix_timestamp) {
        return Err(Error::InvalidArgument);
    }
    Ok((clock.slot, clock.unix_timestamp as u64))
}

fn custody(
    id: &Identity,
    guard: &Account,
    mint: &Account,
    vault: &Account,
) -> Result<(u64, token::Mint), Error> {
    if mint.address() != &id.mint || guard.data_len() != TOTAL {
        return Err(Error::InvalidAccountData);
    }
    let info = token::check_mint(mint)?;
    let amount = token::balance(vault, mint.address(), guard.address(), &info.program)?;
    if amount > info.supply {
        return Err(Error::InvalidAccountData);
    }
    Ok((amount, info))
}

pub fn process_instruction(
    program: &Address,
    accounts: &mut [Account],
    data: &[u8],
) -> ProgramResult {
    if program != &ID {
        return Err(Error::IncorrectProgramId);
    }
    // No opcode accepts an alias. In particular, source and destination
    // must remain distinct even when composed with another instruction.
    if accounts.len() > 7
        || accounts
            .iter()
            .enumerate()
            .any(|(i, a)| accounts[..i].iter().any(|b| a.address() == b.address()))
    {
        return Err(Error::InvalidArgument);
    }
    match (data, accounts) {
        ([0, args @ ..], [creator, guard, mint, system]) => {
            initialize(creator, guard, mint, system, args)
        }
        ([1 | 3, ..], [creator, guard]) => {
            identity(guard, true, Some(creator))?;
            state::stage(&mut guard.try_borrow_mut()?, data)
        }
        ([2], [creator, guard]) => {
            let id = identity(guard, true, Some(creator))?;
            grow(guard, &id)
        }
        ([4, ..], [creator, guard, mint, vault]) => {
            let id = identity(guard, true, Some(creator))?;
            let (balance, _) = custody(&id, guard, mint, vault)?;
            let (slot, now) = clock()?;
            let address = *guard.address();
            state::queue(
                &address,
                &mut guard.try_borrow_mut()?,
                data,
                slot,
                now,
                balance,
            )
        }
        ([5, ..], [guard, mint, vault, dest, program]) => {
            let id = identity(guard, true, None)?;
            let amount = state::take_pending(&mut guard.try_borrow_mut()?, data, clock()?.1)?;
            token::withdraw(&id, guard, mint, vault, dest, program, amount)
        }
        ([6, ..], [guard, mint, vault]) => {
            let id = identity(guard, false, None)?;
            let (balance, _) = custody(&id, guard, mint, vault)?;
            let (slot, now) = clock()?;
            state::assert_lock(&guard.try_borrow()?, data, slot, now, balance)
        }
        ([7, ..], [guard, mint, vault, buyer, seller, source, dest]) if data.len() == 35 => {
            // A classic token account can change its owner after ATA creation.
            // Verify both accounts at the point of sale, including delegates.
            let id = identity(guard, false, None)?;
            let (balance, info) = custody(&id, guard, mint, vault)?;
            if !buyer.is_signer() || !seller.is_signer() {
                return Err(Error::MissingRequiredSignature);
            }
            if data[34] != info.decimals
                || [
                    buyer.address(),
                    seller.address(),
                    source.address(),
                    dest.address(),
                ]
                .contains(&&id.creator)
            {
                return Err(Error::InvalidArgument);
            }
            let offered = token::balance(source, mint.address(), seller.address(), &info.program)?;
            let held = token::balance(dest, mint.address(), buyer.address(), &info.program)?;
            if balance
                .checked_add(offered)
                .and_then(|v| v.checked_add(held))
                .is_none_or(|sum| sum > info.supply)
            {
                return Err(Error::InvalidAccountData);
            }
            let (slot, now) = clock()?;
            state::assert_lock(&guard.try_borrow()?, data, slot, now, balance)
        }
        _ => Err(Error::InvalidInstructionData),
    }
}

#[cfg(test)]
mod tests;
