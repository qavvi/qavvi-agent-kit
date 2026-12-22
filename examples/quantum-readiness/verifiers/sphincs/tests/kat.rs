//! Known-answer tests, stage by stage, against one SLH-DSA-SHA2-128s signature made by
//! @noble/post-quantum 0.7.1 (tests/kat.json). Run with `cargo test`: the first failing stage
//! is where your verifier goes wrong.

use sphincs::slh::{self, Ctx, Adrs, N};

struct Kat {
    pk: [u8; 32],
    msg: Vec<u8>,
    sig: Vec<u8>,
    v: serde_json::Value,
}

fn hex(v: &serde_json::Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}

fn kat() -> Kat {
    let v: serde_json::Value = serde_json::from_str(include_str!("kat.json")).unwrap();
    Kat { pk: hex(&v["publicKey"]).try_into().unwrap(), msg: hex(&v["message"]), sig: hex(&v["signature"]), v }
}

#[test]
fn stage_1_thash() {
    let k = kat();
    let ctx = Ctx::new(&hex(&k.v["thash"]["pkSeed"]));
    let adrs: Adrs = hex(&k.v["thash"]["adrs"]).try_into().unwrap();
    let out = ctx.thash(&adrs, &hex(&k.v["thash"]["input"]));
    assert_eq!(hex::encode(out), k.v["thash"]["output"].as_str().unwrap(), "F(PK.seed, ADRSc, input)");
}

#[test]
fn stage_2_h_msg_and_split() {
    let k = kat();
    let digest = slh::h_msg(&k.sig[..N], &k.pk, &k.msg);
    assert_eq!(hex::encode(digest), k.v["digest"].as_str().unwrap(), "H_msg");
    let (_md, tree, leaf) = slh::split_digest(&digest);
    assert_eq!(tree.to_string(), k.v["treeIndex"].as_str().unwrap(), "tree index");
    assert_eq!(u64::from(leaf), k.v["leafIndex"].as_u64().unwrap(), "leaf index");
}

#[test]
fn stage_3_fors() {
    let k = kat();
    let ctx = Ctx::new(&k.pk[..N]);
    let digest = slh::h_msg(&k.sig[..N], &k.pk, &k.msg);
    let (md, tree, leaf) = slh::split_digest(&digest);
    let fors = slh::fors_pk_from_sig(&ctx, &k.sig[N..slh::HT_OFFSET], &md, tree, leaf);
    assert_eq!(hex::encode(fors), k.v["forsPublicKey"].as_str().unwrap(), "FORS public key");
}

#[test]
fn stage_4_wots_digits() {
    let k = kat();
    let node: [u8; N] = hex(&k.v["forsPublicKey"]).try_into().unwrap();
    let want: Vec<u8> = k.v["layer0Digits"].as_array().unwrap().iter().map(|d| d.as_u64().unwrap() as u8).collect();
    assert_eq!(slh::wots_digits(&node).to_vec(), want, "base-16 digits and checksum");
}

#[test]
fn stage_5_hypertree_layers() {
    let k = kat();
    let ctx = Ctx::new(&k.pk[..N]);
    let mut node: [u8; N] = hex(&k.v["forsPublicKey"]).try_into().unwrap();
    let mut tree: u64 = k.v["treeIndex"].as_str().unwrap().parse().unwrap();
    let mut leaf = k.v["leafIndex"].as_u64().unwrap() as u32;
    for layer in 0..slh::D {
        let off = slh::HT_OFFSET + layer * slh::XMSS_BYTES;
        node = slh::xmss_root_from_sig(&ctx, &k.sig[off..off + slh::XMSS_BYTES], &node, layer as u8, tree, leaf);
        assert_eq!(hex::encode(node), k.v["layerRoots"][layer].as_str().unwrap(), "root of layer {layer}");
        leaf = (tree & 0x1ff) as u32;
        tree >>= 9;
    }
}

#[test]
fn stage_6_verify() {
    let k = kat();
    assert!(slh::verify(&k.pk, &k.msg, &k.sig), "the signature verifies");
    let mut bad = k.sig.clone();
    bad[slh::SIG_BYTES - 1] ^= 1;
    assert!(!slh::verify(&k.pk, &k.msg, &bad), "a flipped byte is refused");
}

#[test]
fn binds_all_signature_regions_and_inputs() {
    let k = kat();
    let mut bad = k.sig.clone();
    for offset in [0, N, 2 * N].into_iter()
        .chain((0..slh::D).flat_map(|i| {
            let start = slh::HT_OFFSET + i * slh::XMSS_BYTES;
            [start, start + slh::WOTS_LEN * N]
        })) {
        bad[offset] ^= 1;
        assert!(!slh::verify(&k.pk, &k.msg, &bad));
        bad[offset] ^= 1;
    }
    let mut other = k.pk;
    other[N] ^= 1;
    assert!(!slh::verify(&other, &k.msg, &k.sig));
    assert!(!slh::verify(&k.pk, &k.msg[1..], &k.sig));
    assert!(!slh::verify(&k.pk, &k.msg, &k.sig[1..]));
    bad.push(0);
    assert!(!slh::verify(&k.pk, &k.msg, &bad));
}
