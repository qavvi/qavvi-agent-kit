//! Classic SPL Token and a strict Token-2022 subset. No mint or freeze authority.
//! Canonical ATAs keep both ends of a scheduled withdrawal unambiguous.
use crate::state::{number, Identity, SEED};
use pinocchio::{
    cpi::{invoke_signed, Seed, Signer},
    error::ProgramError as Error,
    instruction::{InstructionAccount as Meta, InstructionView},
    AccountView as Account, Address, ProgramResult,
};

const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022: Address = Address::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const NATIVE_2022: Address =
    Address::from_str_const("9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP");
const ATA: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const NATIVE: Address = Address::from_str_const("So11111111111111111111111111111111111111112");

fn mint_info(data: &[u8]) -> Result<(u8, u64), Error> {
    // Base mint layout, including both authority option tags.
    if data.len() != 82
        || data[..4] != [0; 4]
        || number(data, 36) == 0
        || data[44] > 18
        || data[45] != 1
        || data[46..50] != [0; 4]
    {
        return Err(Error::InvalidAccountData);
    }
    Ok((data[44], number(data, 36)))
}

pub struct Mint {
    pub program: Address,
    pub decimals: u8,
    pub supply: u64,
}

pub fn check_mint(mint: &Account) -> Result<Mint, Error> {
    if mint.address() == &NATIVE || mint.address() == &NATIVE_2022 || mint.executable() {
        return Err(Error::InvalidAccountData);
    }
    let data = mint.try_borrow()?;
    let program = if mint.owned_by(&TOKEN) && data.len() == 82 {
        TOKEN
    } else if mint.owned_by(&TOKEN_2022) {
        if data.len() != 82 {
            crate::metadata::check(&data, mint.address())?;
        }
        TOKEN_2022
    } else {
        return Err(Error::InvalidAccountData);
    };
    let (decimals, supply) = mint_info(data.get(..82).ok_or(Error::InvalidAccountData)?)?;
    Ok(Mint {
        program,
        decimals,
        supply,
    })
}

fn read_balance(data: &[u8], mint: &Address, owner: &Address) -> Result<u64, Error> {
    // Initialized only, with no delegate, native reserve, or close authority.
    if data.len() != 165
        || &data[..32] != mint.as_ref()
        || &data[32..64] != owner.as_ref()
        || data[72..76] != [0; 4]
        || data[108] != 1
        || data[109..113] != [0; 4]
        || number(data, 121) != 0
        || data[129..133] != [0; 4]
    {
        return Err(Error::InvalidAccountData);
    }
    Ok(number(data, 64))
}

pub fn balance(
    account: &Account,
    mint: &Address,
    owner: &Address,
    program: &Address,
) -> Result<u64, Error> {
    let (ata, _) =
        Address::try_find_program_address(&[owner.as_ref(), program.as_ref(), mint.as_ref()], &ATA)
            .ok_or(Error::InvalidSeeds)?;
    if account.address() != &ata || !account.owned_by(program) || account.executable() {
        return Err(Error::InvalidAccountData);
    }
    let data = account.try_borrow()?;
    // The associated token program always initializes ImmutableOwner on
    // Token-2022 accounts. No other extension or trailing data can follow.
    if program == &TOKEN_2022 {
        if data.len() != 170 || data[165..] != [2, 7, 0, 0, 0] {
            return Err(Error::InvalidAccountData);
        }
        read_balance(&data[..165], mint, owner)
    } else {
        read_balance(&data, mint, owner)
    }
}

#[inline(never)]
pub fn withdraw(
    identity: &Identity,
    guard: &Account,
    mint: &Account,
    vault: &Account,
    dest: &Account,
    program: &Account,
    amount: u64,
) -> ProgramResult {
    let info = check_mint(mint)?;
    if program.address() != &info.program
        || !program.executable()
        || mint.address() != &identity.mint
        || !vault.is_writable()
        || !dest.is_writable()
    {
        return Err(Error::InvalidArgument);
    }
    let src_after = balance(vault, mint.address(), guard.address(), &info.program)?
        .checked_sub(amount)
        .ok_or(Error::InsufficientFunds)?;
    let dst_after = balance(dest, mint.address(), &identity.creator, &info.program)?
        .checked_add(amount)
        .ok_or(Error::ArithmeticOverflow)?;

    let mut data = [0u8; 10];
    data[0] = 12; // SPL TransferChecked
    data[1..9].copy_from_slice(&amount.to_le_bytes());
    data[9] = info.decimals;
    let metas = [
        Meta::writable(vault.address()),
        Meta::readonly(mint.address()),
        Meta::writable(dest.address()),
        Meta::readonly_signer(guard.address()),
    ];
    let ix = InstructionView {
        program_id: &info.program,
        accounts: &metas,
        data: &data,
    };
    let seeds = [
        Seed::from(SEED),
        Seed::from(identity.creator.as_ref()),
        Seed::from(identity.mint.as_ref()),
        Seed::from(&identity.key_hash),
        Seed::from(&identity.schedule),
        Seed::from(&identity.bump),
    ];
    invoke_signed(&ix, &[vault, mint, dest, guard], &[Signer::from(&seeds)])?;
    if balance(vault, mint.address(), guard.address(), &info.program)? != src_after
        || balance(dest, mint.address(), &identity.creator, &info.program)? != dst_after
    {
        return Err(Error::InvalidAccountData);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_supply_non_freezable_base() {
        let mut mint = [0; 82];
        mint[36] = 10;
        mint[44] = 6;
        mint[45] = 1;
        assert_eq!(mint_info(&mint).unwrap(), (6, 10));
        for (offset, value) in [(0, 1), (36, 0), (44, 19), (45, 0), (46, 1)] {
            let mut bad = mint;
            bad[offset] = value;
            assert!(mint_info(&bad).is_err());
        }
        assert!(mint_info(&mint[..81]).is_err());
    }

    #[test]
    fn validates_custody_and_rejects_spending_authorities() {
        let mut vault = [0; 165];
        vault[..32].copy_from_slice(TOKEN.as_ref());
        vault[32..64].copy_from_slice(ATA.as_ref());
        vault[64] = 12;
        vault[108] = 1;
        assert_eq!(read_balance(&vault, &TOKEN, &ATA).unwrap(), 12);
        for offset in [0, 32, 72, 108, 109, 121, 129] {
            let mut bad = vault;
            bad[offset] ^= 1;
            assert!(read_balance(&bad, &TOKEN, &ATA).is_err());
        }
        assert!(read_balance(&vault[..164], &TOKEN, &ATA).is_err());
    }
}
