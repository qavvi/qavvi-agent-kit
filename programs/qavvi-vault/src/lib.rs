//! Bind the vault and all signed actions to one compile-time program address.
#![cfg_attr(target_os = "solana", no_std)]

mod policy;
use pinocchio::{
    cpi::{invoke_signed, Seed, Signer},
    error::ProgramError as Error,
    instruction::{InstructionAccount as Meta, InstructionView},
    sysvars::{clock::Clock, rent::Rent, Sysvar},
    AccountView as Account, Address, ProgramResult, Resize,
};
use pinocchio_system::instructions::CreateAccountAllowPrefund;
use policy::*;

#[cfg(target_os = "solana")]
pinocchio::program_entrypoint!(process_instruction);
#[cfg(target_os = "solana")]
pinocchio::no_allocator!();
#[cfg(target_os = "solana")]
pinocchio::nostd_panic_handler!();

fn initialize(payer: &Account, vault: &mut Account, system: &Account, key: &[u8]) -> ProgramResult {
    let (address, hash, bump) = derive(key)?;
    if !payer.is_signer()
        || !payer.is_writable()
        || !vault.is_writable()
        || vault.address() != &address
        || !vault.is_data_empty()
        || !vault.owned_by(&pinocchio_system::ID)
        || system.address() != &pinocchio_system::ID
    {
        return Err(Error::InvalidArgument);
    }
    // Conservative registration guard for degenerate keys. Each packed
    // t1 row must have a sampled coefficient safely away from both bounds.
    for row in key[32..].chunks_exact(320) {
        if !row.chunks_exact(5).any(|chunk| {
            let c = u16::from_le_bytes([chunk[0], chunk[1]]) & 1023;
            (32..=991).contains(&c)
        }) {
            return Err(Error::InvalidArgument);
        }
    }
    let bump_seed = [bump];
    let seeds = [
        Seed::from(DOMAIN),
        Seed::from(&hash),
        Seed::from(&bump_seed),
    ];
    // Fund rent for the final size. Runtime growth limit is 10 KiB per instruction.
    let mut create =
        CreateAccountAllowPrefund::with_minimum_balance(payer, vault, TOTAL as u64, &ID, None)?;
    create.space = INITIAL as u64;
    create.invoke_signed(&[Signer::from(&seeds)])?;
    if vault.data_len() != INITIAL || !vault.owned_by(&ID) {
        return Err(Error::InvalidAccountData);
    }
    let mut state = vault.try_borrow_mut()?;
    state[..8].copy_from_slice(TAG);
    state[8..16].fill(0);
    state[16..KEY_END].copy_from_slice(key);
    Ok(())
}

fn grow(vault: &mut Account) -> ProgramResult {
    if !vault.owned_by(&ID) || !vault.is_writable() || !matches!(vault.data_len(), INITIAL | MIDDLE)
    {
        return Err(Error::InvalidAccountData);
    }
    {
        let state = vault.try_borrow()?;
        if &state[..8] != TAG || derive(&state[16..KEY_END])?.0 != *vault.address() {
            return Err(Error::InvalidAccountData);
        }
    }
    vault.resize(vault.data_len() + 10240)?;
    if vault.data_len() == TOTAL {
        prepare(&mut vault.try_borrow_mut()?[..])?;
    }
    Ok(())
}

// Strict classic SPL account validation before and after CPI.
fn balance(account: &Account, mint: &Address, owner: Option<&Address>) -> Result<u64, Error> {
    let d = account.try_borrow()?;
    if !account.owned_by(&TOKEN)
        || !account.is_writable()
        || d.len() != 165
        || &d[..32] != mint.as_ref()
        || d[72..76] != [0; 4]
        || d[108] != 1
        || d[129..133] != [0; 4]
    {
        return Err(Error::InvalidAccountData);
    }
    match owner {
        Some(expected) if &d[32..64] != expected.as_ref() => return Err(Error::InvalidAccountData),
        None => {
            let recipient = Address::try_from(&d[32..64]).map_err(|_| Error::InvalidAccountData)?;
            if ata(&recipient, mint)? != *account.address() {
                return Err(Error::InvalidAccountData);
            }
        }
        _ => (),
    }
    Ok(raw(&d[64..72]))
}

#[inline(never)]
fn swap(a: &[Account], p: Approval, signer: Signer) -> ProgramResult {
    let [vault, auth, config, pool, source, dest, input, output, token, wsol, usdc, observation, raydium] =
        a
    else {
        return Err(Error::InvalidArgument);
    };
    if !raydium.executable()
        || !token.executable()
        || !pool.owned_by(&RAYDIUM)
        || !config.owned_by(&RAYDIUM)
        || !observation.owned_by(&RAYDIUM)
    {
        return Err(Error::InvalidAccountData);
    }
    let before_in = balance(source, &WSOL, Some(vault.address()))?;
    let before_out = balance(dest, &USDC, Some(vault.address()))?;
    let mut data = [0u8; 24];
    data[..8].copy_from_slice(&[143, 190, 90, 218, 196, 30, 51, 222]);
    data[8..16].copy_from_slice(&p.amount.to_le_bytes());
    data[16..].copy_from_slice(&p.floor.to_le_bytes());
    let metas = [
        Meta::readonly_signer(vault.address()),
        Meta::readonly(auth.address()),
        Meta::readonly(config.address()),
        Meta::writable(pool.address()),
        Meta::writable(source.address()),
        Meta::writable(dest.address()),
        Meta::writable(input.address()),
        Meta::writable(output.address()),
        Meta::readonly(token.address()),
        Meta::readonly(token.address()),
        Meta::readonly(wsol.address()),
        Meta::readonly(usdc.address()),
        Meta::writable(observation.address()),
    ];
    let ix = InstructionView {
        program_id: &RAYDIUM,
        accounts: &metas,
        data: &data,
    };
    invoke_signed(
        &ix,
        &[
            vault,
            auth,
            config,
            pool,
            source,
            dest,
            input,
            output,
            token,
            token,
            wsol,
            usdc,
            observation,
        ],
        &[signer],
    )?;
    let after_in = balance(source, &WSOL, Some(vault.address()))?;
    let after_out = balance(dest, &USDC, Some(vault.address()))?;
    check_deltas(&p, before_in, after_in, before_out, after_out)
}

fn check_deltas(
    p: &Approval,
    before_in: u64,
    after_in: u64,
    before_out: u64,
    after_out: u64,
) -> ProgramResult {
    let credit = after_out
        .checked_sub(before_out)
        .ok_or(Error::InvalidAccountData)?;
    if before_in.checked_sub(after_in) != Some(p.amount)
        || (if p.floor == 0 {
            credit != p.amount
        } else {
            credit < p.floor
        })
    {
        return Err(Error::InvalidAccountData);
    }
    Ok(())
}

#[inline(never)]
fn withdraw(a: &[Account], p: Approval, signer: Signer) -> ProgramResult {
    let [vault, source, dest, token, mint] = a else {
        return Err(Error::InvalidArgument);
    };
    if !token.executable() || !mint.owned_by(&TOKEN) {
        return Err(Error::InvalidAccountData);
    }
    let before_in = balance(source, mint.address(), Some(vault.address()))?;
    let before_out = balance(dest, mint.address(), None)?;
    // SPL TransferChecked. The mint and exact destination are signed.
    let mut data = [0u8; 10];
    data[0] = 12;
    data[1..9].copy_from_slice(&p.amount.to_le_bytes());
    data[9] = if mint.address() == &WSOL { 9 } else { 6 };
    let metas = [
        Meta::writable(source.address()),
        Meta::readonly(mint.address()),
        Meta::writable(dest.address()),
        Meta::readonly_signer(vault.address()),
    ];
    let ix = InstructionView {
        program_id: &TOKEN,
        accounts: &metas,
        data: &data,
    };
    invoke_signed(&ix, &[source, mint, dest, vault], &[signer])?;
    let after_in = balance(source, mint.address(), Some(vault.address()))?;
    let after_out = balance(dest, mint.address(), None)?;
    check_deltas(&p, before_in, after_in, before_out, after_out)
}

// A terminal vault retains its tag and incremented nonce. Keeping this PDA
// rent exempt prevents a fresh registration from resetting the nonce to zero.
#[inline(never)]
fn exit_vault(a: &mut [Account], signer: Signer) -> ProgramResult {
    let [vault, wsol, usdc, recipient, token] = a else {
        return Err(Error::InvalidArgument);
    };
    if !token.executable()
        || !recipient.is_signer()
        || !recipient.is_writable()
        || recipient.executable()
        || !recipient.owned_by(&pinocchio_system::ID)
        || !recipient.is_data_empty()
        || balance(wsol, &WSOL, Some(vault.address()))? != 0
        || balance(usdc, &USDC, Some(vault.address()))? != 0
    {
        return Err(Error::InvalidAccountData);
    }

    let keep = Rent::get()?.try_minimum_balance(TERMINAL_LEN)?;
    if keep == 0 {
        return Err(Error::InvalidAccountData);
    }
    let refund = vault
        .lamports()
        .checked_sub(keep)
        .ok_or(Error::InsufficientFunds)?;
    let after_closes = recipient
        .lamports()
        .checked_add(wsol.lamports())
        .and_then(|v| v.checked_add(usdc.lamports()))
        .ok_or(Error::ArithmeticOverflow)?;
    let final_balance = after_closes
        .checked_add(refund)
        .ok_or(Error::ArithmeticOverflow)?;

    for source in [&*wsol, &*usdc] {
        let metas = [
            Meta::writable(source.address()),
            Meta::writable(recipient.address()),
            Meta::readonly_signer(vault.address()),
        ];
        let ix = InstructionView {
            program_id: &TOKEN,
            accounts: &metas,
            data: &[9], // SPL CloseAccount
        };
        invoke_signed(
            &ix,
            &[source, &*recipient, &*vault],
            core::slice::from_ref(&signer),
        )?;
        if source.lamports() != 0 {
            return Err(Error::InvalidAccountData);
        }
    }
    if recipient.lamports() != after_closes {
        return Err(Error::InvalidAccountData);
    }

    vault.resize(TERMINAL_LEN)?;
    vault.try_borrow_mut()?[..8].copy_from_slice(TERMINAL);
    vault.set_lamports(keep);
    recipient.set_lamports(final_balance);
    Ok(())
}

pub fn process_instruction(
    program_id: &Address,
    accounts: &mut [Account],
    data: &[u8],
) -> ProgramResult {
    if program_id != &ID {
        return Err(Error::IncorrectProgramId);
    }
    match (data, accounts) {
        ([0, key @ ..], [payer, vault, system]) => initialize(payer, vault, system, key),
        ([3], [vault]) => grow(vault),
        ([op @ (SWAP | WITHDRAW | EXIT), ..], a) if a.len() == if *op == SWAP { 13 } else { 5 } => {
            if !a[0].owned_by(&ID) || !a[0].is_writable() || a[0].is_signer() {
                return Err(Error::InvalidAccountData);
            }
            let mut keys = [Address::default(); 13];
            for (out, account) in keys.iter_mut().zip(&*a) {
                *out = *account.address();
            }
            let n = a.len();
            let approval = approve(
                &mut a[0].try_borrow_mut()?[..],
                &keys[..n],
                data,
                Clock::get()?.slot,
            )?;
            let bump = [approval.bump];
            let hash = approval.key_hash;
            let seeds = [Seed::from(DOMAIN), Seed::from(&hash), Seed::from(&bump)];
            let signer = Signer::from(&seeds);
            match *op {
                SWAP => swap(a, approval, signer),
                WITHDRAW => withdraw(a, approval, signer),
                EXIT => exit_vault(a, signer),
                _ => Err(Error::InvalidInstructionData),
            }
        }
        _ => Err(Error::InvalidInstructionData),
    }
}

#[cfg(test)]
mod tests;
