//! Independent wire checks for all six deterministic vote registration cases.
//! Solana's Rust SDK decodes V1. V2 only shares the post-prefix message fields.
//! Its typed signatures below are fixture checks, with no native V2 runtime,
//! program execution, packet admission or validator activation implied.
use base64::{engine::general_purpose::STANDARD, Engine};
use solana_address::Address;
use solana_message::{v1, MessageHeader, VersionedMessage};
use solana_ml_dsa::ml_dsa_44::{Signature as Proof, VerifyingKey};
use solana_sha256_hasher::hash;
use solana_signature::Signature;
use std::{process::Command, sync::OnceLock};

const VOTE_PROGRAM: Address =
    Address::from_str_const("Vote111111111111111111111111111111111111111");
const VOTE: Address = Address::from_str_const("F69dMN4YrYLppACpxQyGz3AYXvYLyWnMAVtBvfJSFuNf");
const WITHDRAWER: Address = Address::from_str_const("27Ecfk2C6r4DiJk6Pogm1ipJJ6nW8gdRPkUbGLzrNU7V");
const TYPED: Address = Address::from_str_const("8KpY9UWwJ4XiePr47xEjv7sg55urczaZRGbcQkub9MHv");
const RENT_PAYER: Address = Address::from_str_const("J22CAmeZa9gBAAdjhErSWRrwuf8Meu5S7qCy46JzFtAF");
const PAYLOAD_HASH: &str = "5rdgvSuRTUYXvrn5kvXoQdJiSrMZba5jrGBLeFmhkUCk";

fn packets() -> &'static [Vec<u8>; 6] {
    static PACKETS: OnceLock<[Vec<u8>; 6]> = OnceLock::new();
    PACKETS.get_or_init(|| {
        let output = Command::new("node")
            .current_dir("../..")
            .args([
                "--input-type=module",
                "-e",
                r#"
                  import {registrationFixtures} from "./cli/vote-registration.mjs";
                  console.log(JSON.stringify(registrationFixtures().map(
                    ({wire}) => Buffer.from(wire).toString("base64"))));
                "#,
            ])
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let encoded: [String; 6] = serde_json::from_slice(&output.stdout).unwrap();
        encoded.map(|s| STANDARD.decode(s).unwrap())
    })
}

fn check_registration(message: &v1::Message, n: u8, withdrawer: Address) {
    let (registration, _) = Address::find_program_address(
        &[VOTE.as_ref(), b"pq_finalization_vote_pubkey"],
        &VOTE_PROGRAM,
    );
    let mut keys = vec![
        withdrawer,
        registration,
        VOTE,
        Address::default(),
        VOTE_PROGRAM,
    ];
    if n == 2 {
        keys.insert(0, RENT_PAYER);
    }
    assert_eq!(
        message.header,
        MessageHeader {
            num_required_signatures: n,
            num_readonly_signed_accounts: n - 1,
            num_readonly_unsigned_accounts: 3,
        }
    );
    assert_eq!(message.account_keys, keys);
    assert_eq!(
        message.lifetime_specifier.to_string(),
        "2JpcdVYg12rgBD8tXmfuFfJ9TXvGJSbsUzgoFMAS7YSi"
    );
    assert_eq!(
        message.config,
        v1::TransactionConfig::empty()
            .with_compute_unit_limit(200_000)
            .with_loaded_accounts_data_size_limit(1_048_576)
    );
    assert_eq!(message.instructions.len(), 1);
    let ix = &message.instructions[0];
    assert_eq!(ix.program_id_index, n + 3);
    assert_eq!(ix.accounts, [n + 1, n, n - 1, 0, n + 2]);
    assert_eq!(ix.data.len(), 3736);
    assert_eq!(ix.data[..4], 21u32.to_le_bytes());
    assert_eq!(hash(&ix.data).to_string(), PAYLOAD_HASH);

    let public_key = &ix.data[4..1316];
    let verifier = VerifyingKey::<false>::ref_from_bytes(public_key).unwrap();
    let signature = Proof::ref_from_bytes(&ix.data[1316..]).unwrap();
    let challenge = [VOTE.as_ref(), public_key].concat();
    verifier
        .verify_with_context(&challenge, b"ALPENGLOW_PQ_POP", signature)
        .unwrap();
    assert!(verifier.verify(&challenge, signature).is_err());
}

fn check_ed25519(raw: &[u8], signer: Address, body: &[u8]) {
    let sig = Signature::try_from(raw).unwrap();
    assert!(sig.verify(signer.as_ref(), body));
    let mut changed = body.to_vec();
    changed[0] ^= 1;
    assert!(!sig.verify(signer.as_ref(), &changed));
}

#[test]
#[ignore = "requires Node and SDK dependencies"]
fn solana_v1_registration_wire_and_signatures() {
    for (i, wire) in packets()[..2].iter().enumerate() {
        let n = (i + 1) as u8;
        // A separate payer adds 32 bytes for the account and 64 for its
        // signature. The signed second packet exceeds V1's cap by 19 bytes.
        assert_eq!(wire.len(), 4019 + 96 * i);
        assert_eq!(wire.len() <= v1::MAX_TRANSACTION_SIZE, n == 1);
        let (body, signatures) = wire.split_at(wire.len() - usize::from(n) * v1::SIGNATURE_SIZE);
        let decoded: VersionedMessage = wincode::deserialize(body).unwrap();
        decoded.sanitize().unwrap();
        assert_eq!(decoded.serialize(), body);
        let VersionedMessage::V1(message) = decoded else {
            panic!("expected V1")
        };
        check_registration(&message, n, WITHDRAWER);
        for (sig, signer) in signatures
            .as_chunks::<64>()
            .0
            .iter()
            .zip(&message.account_keys)
        {
            check_ed25519(sig, *signer, body);
        }
        println!(
            "V1 {n} signer(s), {} bytes, Rust signatures and proof verified",
            wire.len()
        );
    }
}

fn check_typed_withdrawer(record: &[u8], body: &[u8]) {
    assert_eq!(record.len(), 3734);
    assert_eq!(record[0], 1);
    let public_key = &record[2..1314];
    let (address, bump) = Address::find_program_address(
        &[b"typed-signer", &[1], hash(public_key).as_ref()],
        &Address::default(),
    );
    assert_eq!(address, TYPED);
    assert_eq!(record[1], bump);
    let verifier = VerifyingKey::<false>::ref_from_bytes(public_key).unwrap();
    let signature = Proof::ref_from_bytes(&record[1314..]).unwrap();
    verifier
        .verify_with_context(body, TYPED.as_ref(), signature)
        .unwrap();
    assert!(verifier
        .verify_with_context(body, VOTE.as_ref(), signature)
        .is_err());
    let mut changed = body.to_vec();
    changed[0] = v1::V1_PREFIX;
    assert!(verifier
        .verify_with_context(&changed, TYPED.as_ref(), signature)
        .is_err());
}

#[test]
#[ignore = "requires Node and SDK dependencies"]
fn typed_v2_registration_fixture_records() {
    for (i, wire) in packets()[2..].iter().enumerate() {
        let n = 1 + (i % 2) as u8;
        let typed = i >= 2;
        assert_eq!(wire.len(), [4020, 4117, 7689, 7786][i]);
        let (body, mut records) = wire.split_at(if n == 1 { 3955 } else { 3987 });
        assert_eq!(body[0], 130);
        // Only decode the common fields. All signatures cover the original
        // V2 bytes including 0x82, never a reconstructed V1 envelope.
        let message = v1::deserialize(&body[1..]).unwrap();
        message.validate().unwrap();
        assert_eq!(wincode::serialize(&message).unwrap(), &body[1..]);
        check_registration(&message, n, if typed { TYPED } else { WITHDRAWER });
        if n == 2 {
            assert_eq!(records[0], 0);
            check_ed25519(&records[1..65], RENT_PAYER, body);
            records = &records[65..];
        }
        if typed {
            check_typed_withdrawer(records, body);
        } else {
            assert_eq!(records.len(), 65);
            assert_eq!(records[0], 0);
            check_ed25519(&records[1..], WITHDRAWER, body);
        }
        println!(
            "V2 fixture {n} signer(s), {} bytes, Rust signatures and proof verified",
            wire.len()
        );
    }
}
