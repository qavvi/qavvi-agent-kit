// Place this file in rust/crates/kit/tests in a checkout of Solana Pay Kit.
use base64::{engine::general_purpose::STANDARD, Engine};
use solana_pay_kit::core::pq::typed_tx::TypedTransaction;
use std::{collections::HashSet, env, fs, path::PathBuf};

#[test]
fn verifies_and_round_trips_the_36_v2_wires() {
    let dir = PathBuf::from(env::var_os("QAVVI_FIXTURES").expect("set QAVVI_FIXTURES"));
    let mut seen = HashSet::new();
    for (file, count) in [("edgenet.json", 33), ("mixed.json", 3)] {
        let rows: Vec<serde_json::Value> =
            serde_json::from_slice(&fs::read(dir.join(file)).unwrap()).unwrap();
        assert_eq!(rows.len(), count, "{file}");
        for (i, row) in rows.iter().enumerate() {
            let wire = STANDARD
                .decode(row["wireBase64"].as_str().unwrap())
                .unwrap();
            let tx = TypedTransaction::deserialize(&wire)
                .unwrap_or_else(|e| panic!("{file}[{i}] decode failed: {e}"));
            tx.verify(&[])
                .unwrap_or_else(|e| panic!("{file}[{i}] verification failed: {e}"));
            assert_eq!(
                tx.message.account_keys[0].to_string(),
                row["payer"],
                "{file}[{i}]"
            );
            assert_eq!(tx.serialize().unwrap(), wire, "{file}[{i}]");
            assert!(seen.insert(wire), "{file}[{i}] duplicate");
        }
    }
    assert_eq!(seen.len(), 36);
}
