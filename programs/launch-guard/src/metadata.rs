//! Deliberately narrow Token-2022 allowlist. A mutable pointer, mutable
//! metadata or unsupported extension could invalidate the vault's transfer
//! checks later. No metadata value authorizes a withdrawal.
use pinocchio::{error::ProgramError as Error, Address, ProgramResult};

const BAD: Error = Error::InvalidAccountData;
const MAX_PAIRS: usize = 32;

fn read_u32(bytes: &mut &[u8]) -> Result<usize, Error> {
    let (field, rest) = bytes.split_first_chunk::<4>().ok_or(BAD)?;
    *bytes = rest;
    Ok(u32::from_le_bytes(*field) as usize)
}

fn read_text<'a>(bytes: &mut &'a [u8]) -> Result<&'a str, Error> {
    let len = read_u32(bytes)?;
    let (text, rest) = bytes.split_at_checked(len).ok_or(BAD)?;
    *bytes = rest;
    core::str::from_utf8(text).map_err(|_| BAD)
}

#[inline(never)]
fn check_fields(mut bytes: &[u8]) -> ProgramResult {
    for _ in 0..3 {
        read_text(&mut bytes)?; // name, symbol and URI
    }
    let count = read_u32(&mut bytes)?;
    if count > MAX_PAIRS {
        return Err(BAD);
    }
    let mut keys = [""; MAX_PAIRS];
    for i in 0..count {
        let key = read_text(&mut bytes)?;
        if keys[..i].contains(&key) {
            return Err(BAD);
        }
        keys[i] = key;
        read_text(&mut bytes)?;
    }
    if bytes.is_empty() {
        Ok(())
    } else {
        Err(BAD)
    }
}

// Called only for extended mints. The sole supported layout is precisely
// one self-referencing MetadataPointer and one immutable TokenMetadata.
#[inline(never)]
pub fn check(data: &[u8], mint: &Address) -> ProgramResult {
    if data.len() <= 166 || data.len() == 355 || data[82..165] != [0; 83] || data[165] != 1 {
        return Err(BAD);
    }
    let mut tlv = &data[166..];
    let mut pointer = false;
    let mut metadata = false;
    for _ in 0..2 {
        let ([lo, hi, a, b], rest) = tlv.split_first_chunk::<4>().ok_or(BAD)?;
        let kind = u16::from_le_bytes([*lo, *hi]);
        let len = usize::from(u16::from_le_bytes([*a, *b]));
        let (value, rest) = rest.split_at_checked(len).ok_or(BAD)?;
        if len < 64 || value[..32] != [0; 32] || &value[32..64] != mint.as_ref() {
            return Err(BAD);
        }
        match kind {
            18 if !pointer && len == 64 => pointer = true,
            19 if !metadata && (80..=4096).contains(&len) => {
                check_fields(&value[64..])?;
                metadata = true;
            }
            _ => return Err(BAD),
        }
        tlv = rest;
    }
    // Token-2022 avoids a collision with the multisig length by padding a
    // 355-byte record with two zero bytes. No other trailing data is accepted.
    if !tlv.is_empty() && !(data.len() == 357 && tlv == [0; 2]) {
        return Err(BAD);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::ID;

    fn record(name: usize, pairs: &[&str]) -> Vec<u8> {
        let mut data = vec![0; 166];
        data[165] = 1;
        data.extend([18, 0, 64, 0]);
        data.extend([0; 32]);
        data.extend(ID.as_ref());
        let mut value = vec![0; 32];
        value.extend(ID.as_ref());
        value.extend((name as u32).to_le_bytes());
        value.resize(value.len() + name, b'a');
        value.extend([0; 8]); // empty symbol and URI
        value.extend((pairs.len() as u32).to_le_bytes());
        for pair in pairs {
            value.extend((pair.len() as u32).to_le_bytes());
            value.extend(pair.as_bytes());
            value.extend([0; 4]);
        }
        data.extend([19, 0]);
        data.extend((value.len() as u16).to_le_bytes());
        data.extend(value);
        if data.len() == 355 {
            data.extend([0; 2]);
        }
        data
    }

    #[test]
    fn immutable_self_reference_only_and_order_independent() {
        let mut data = record(8, &["hello", "solana"]);
        check(&data, &ID).unwrap();
        for i in [82, 165, 166, 168, 170, 202, 234, 235, 237, 238, 270, 302] {
            data[i] ^= 1;
            assert!(check(&data, &ID).is_err(), "offset {i}");
            data[i] ^= 1;
        }
        for i in 0..data.len() {
            assert!(check(&data[..i], &ID).is_err());
        }
        data[166..].rotate_left(68);
        check(&data, &ID).unwrap();
        data.extend([7, 0, 0, 0]);
        assert!(check(&data, &ID).is_err());
    }

    #[test]
    fn borsh_bounds_duplicates_utf8_and_padding() {
        let mut padded = record(37, &[]);
        assert_eq!(padded.len(), 357);
        check(&padded, &ID).unwrap();
        assert!(check(&padded[..355], &ID).is_err());
        padded[356] = 255;
        assert!(check(&padded, &ID).is_err());
        let mut malformed = record(1, &[]);
        malformed[306] = 255;
        assert!(check(&malformed, &ID).is_err());
        malformed[302..306].fill(255);
        assert!(check(&malformed, &ID).is_err());
        assert!(check(&record(1, &["dup", "dup"]), &ID).is_err());
        assert!(check(&record(1, &["tag"; 33]), &ID).is_err());
        check(&record(4016, &[]), &ID).unwrap();
        assert!(check(&record(4017, &[]), &ID).is_err());
    }
}
