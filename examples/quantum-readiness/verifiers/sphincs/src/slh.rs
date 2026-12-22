//! SLH-DSA-SHA2-128s verification (FIPS 205), pure SLH-DSA with an empty context.
//!
//!
//! FIPS 205: https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.205.pdf
//!
//! Parameters (Table 2): n = 16, h = 63, d = 7, h' = 9, a = 12, k = 14, lg w = 4, m = 30.
//! Every hash is SHA-256, so on chain each one is a single `sol_sha256` syscall
//! (`solana_sha256_hasher::hashv(&[a, b, c])` hashes the concatenation of its slices).
//!
//! Signature layout (7,856 bytes):
//!   [0..16)          R, the randomizer
//!   [16..2928)       FORS: 14 trees x (secret value 16 + auth path 12 x 16) = 14 x 208
//!   [2928..7856)     hypertree: 7 layers x (WOTS+ 35 x 16 + auth path 9 x 16) = 7 x 704
//!
//! The SHA2 hashes for category 1 (section 11.2.1):
//!   F / H / T_l(PK.seed, ADRS, M) = Trunc_16(SHA-256(PK.seed || 0^48 || ADRSc || M))
//!   H_msg(R, PK.seed, PK.root, M) = MGF1-SHA-256(R || PK.seed || SHA-256(R || PK.seed || PK.root || M), 30)
//! and pure SLH-DSA with an empty context signs M = 0x00 || 0x00 || message (Algorithm 22).

use solana_sha256_hasher::hashv;

pub const N: usize = 16;
pub const K: usize = 14;
pub const A: usize = 12;
pub const D: usize = 7;
pub const HP: usize = 9;
pub const WOTS_LEN: usize = 35;

pub const FORS_TREE_BYTES: usize = (1 + A) * N; // 208
pub const FORS_BYTES: usize = K * FORS_TREE_BYTES; // 2,912
pub const XMSS_BYTES: usize = (WOTS_LEN + HP) * N; // 704
pub const SIG_BYTES: usize = N + FORS_BYTES + D * XMSS_BYTES; // 7,856
pub const HT_OFFSET: usize = N + FORS_BYTES; // 2,928

/// FIPS 205 address types (section 4.2).
pub const WOTS_HASH: u8 = 0;
pub const WOTS_PK: u8 = 1;
pub const TREE: u8 = 2;
pub const FORS_TREE: u8 = 3;
pub const FORS_ROOTS: u8 = 4;

/// Compressed address ADRSc (section 11.2), 22 bytes, big-endian words:
///   [0]       layer address (1 byte)
///   [1..9)    tree address (8 bytes)
///   [9]       type (1 byte)
///   [10..14)  key pair address
///   [14..18)  chain address / tree height
///   [18..22)  hash address / tree index
pub type Adrs = [u8; 22];

#[inline(always)]
pub fn set_layer(a: &mut Adrs, layer: u8) {
    a[0] = layer;
}
#[inline(always)]
pub fn set_tree(a: &mut Adrs, tree: u64) {
    a[1..9].copy_from_slice(&tree.to_be_bytes());
}
/// `setTypeAndClear`: sets the type and zeroes the last 12 bytes.
#[inline(always)]
pub fn set_type_and_clear(a: &mut Adrs, t: u8) {
    a[9] = t;
    a[10..22].fill(0);
}
#[inline(always)]
pub fn set_keypair(a: &mut Adrs, kp: u32) {
    a[10..14].copy_from_slice(&kp.to_be_bytes());
}
/// Chain address (WOTS+) and tree height (trees) share these bytes.
#[inline(always)]
pub fn set_chain_or_height(a: &mut Adrs, v: u32) {
    a[14..18].copy_from_slice(&v.to_be_bytes());
}
/// Hash address (WOTS+) and tree index (trees) share these bytes.
#[inline(always)]
pub fn set_hash_or_index(a: &mut Adrs, v: u32) {
    a[18..22].copy_from_slice(&v.to_be_bytes());
}

/// `PK.seed || 0^48`: the first SHA-256 block of every tweakable hash.
pub struct Ctx {
    seed_block: [u8; 64],
}

impl Ctx {
    pub fn new(pk_seed: &[u8]) -> Self {
        let mut seed_block = [0u8; 64];
        seed_block[..N].copy_from_slice(&pk_seed[..N]);
        Ctx { seed_block }
    }

    // FIPS 205 section 11.2.1, category 1.
    #[inline(always)]
    pub fn thash(&self, adrs: &Adrs, input: &[u8]) -> [u8; N] {
        let mut out = [0; N];
        out.copy_from_slice(&hashv(&[&self.seed_block, adrs, input]).as_ref()[..N]);
        out
    }

    // Both FORS and XMSS climb a binary authentication path. FORS includes
    // the tree number in the high bits of the starting index.
    fn root(&self, mut addr: Adrs, mut index: u32, mut node: [u8; N], path: &[u8]) -> [u8; N] {
        let mut pair = [0; N * 2];
        for (level, sibling) in path.chunks_exact(N).enumerate() {
            let (left, right) = pair.split_at_mut(N);
            if index & 1 == 0 {
                left.copy_from_slice(&node);
                right.copy_from_slice(sibling);
            } else {
                left.copy_from_slice(sibling);
                right.copy_from_slice(&node);
            }
            index >>= 1;
            set_chain_or_height(&mut addr, level as u32 + 1);
            set_hash_or_index(&mut addr, index);
            node = self.thash(&addr, &pair);
        }
        node
    }
}

/// Pure SLH-DSA, empty context. MGF1 needs only counter zero for 30 bytes.
pub fn h_msg(r: &[u8], pk: &[u8; 32], message: &[u8]) -> [u8; 30] {
    let inner = hashv(&[r, pk, &[0, 0], message]);
    let expanded = hashv(&[r, &pk[..N], inner.as_ref(), &[0; 4]]);
    let mut digest = [0; 30];
    digest.copy_from_slice(&expanded.as_ref()[..30]);
    digest
}

pub fn split_digest(digest: &[u8; 30]) -> ([u8; 21], u64, u32) {
    let mut md = [0; 21];
    md.copy_from_slice(&digest[..21]);
    let mut tree = [0; 8];
    tree[1..].copy_from_slice(&digest[21..28]);
    let leaf = u16::from_be_bytes([digest[28], digest[29]]);
    (md, u64::from_be_bytes(tree) & ((1 << 54) - 1), u32::from(leaf & 511))
}

/// Algorithm 17. Two consecutive 12-bit FORS indices share three bytes.
#[inline(never)]
pub fn fors_pk_from_sig(ctx: &Ctx, sig_fors: &[u8], md: &[u8; 21], tree: u64, leaf: u32) -> [u8; N] {
    let mut addr = [0; 22];
    set_tree(&mut addr, tree);
    set_type_and_clear(&mut addr, FORS_TREE);
    set_keypair(&mut addr, leaf);
    let mut roots = [0; K * N];
    for i in 0..K {
        let off = 3 * (i / 2);
        let part = if i & 1 == 0 {
            (u32::from(md[off]) << 4) | u32::from(md[off+1] >> 4)
        } else {
            (u32::from(md[off+1] & 15) << 8) | u32::from(md[off+2])
        };
        let idx = ((i as u32) << A) | part;
        let start = i * FORS_TREE_BYTES;
        let block = &sig_fors[start..start + FORS_TREE_BYTES];
        set_hash_or_index(&mut addr, idx);
        let node = ctx.thash(&addr, &block[..N]);
        let root = ctx.root(addr, idx, node, &block[N..]);
        roots[i*N..(i+1)*N].copy_from_slice(&root);
    }
    set_type_and_clear(&mut addr, FORS_ROOTS);
    set_keypair(&mut addr, leaf);
    ctx.thash(&addr, &roots)
}

pub fn wots_digits(msg: &[u8; N]) -> [u8; WOTS_LEN] {
    let mut digits = [0; WOTS_LEN];
    let mut sum = 0u16;
    for (i, &byte) in msg.iter().enumerate() {
        digits[i*2] = byte >> 4;
        digits[i*2+1] = byte & 15;
        sum += 30 - u16::from(byte >> 4) - u16::from(byte & 15);
    }
    digits[32] = (sum >> 8) as u8;
    digits[33] = ((sum >> 4) & 15) as u8;
    digits[34] = (sum & 15) as u8;
    digits
}

/// Algorithms 8 and 11. Each endpoint goes into the WOTS+ public key.
#[inline(never)]
pub fn xmss_root_from_sig(ctx: &Ctx, sig_xmss: &[u8], msg: &[u8; N], layer: u8, tree: u64, leaf: u32) -> [u8; N] {
    let mut addr = [0; 22];
    set_layer(&mut addr, layer);
    set_tree(&mut addr, tree);
    set_type_and_clear(&mut addr, WOTS_HASH);
    set_keypair(&mut addr, leaf);
    let mut endpoints = [0; N * WOTS_LEN];
    let digits = wots_digits(msg);
    for (i, &digit) in digits.iter().enumerate() {
        set_chain_or_height(&mut addr, i as u32);
        let mut value = [0; N];
        value.copy_from_slice(&sig_xmss[i*N..(i+1)*N]);
        for step in digit..15 {
            // The high bytes of the address word remain zero throughout.
            addr[21] = step;
            value = ctx.thash(&addr, &value);
        }
        endpoints[i*N..(i+1)*N].copy_from_slice(&value);
    }
    set_type_and_clear(&mut addr, WOTS_PK);
    set_keypair(&mut addr, leaf);
    let node = ctx.thash(&addr, &endpoints);
    set_type_and_clear(&mut addr, TREE);
    ctx.root(addr, leaf, node, &sig_xmss[N*WOTS_LEN..])
}

/// Algorithm 20. The length check fixes all offsets before reading the signature.
pub fn verify(pk: &[u8; 32], message: &[u8], sig: &[u8]) -> bool {
    if sig.len() != SIG_BYTES {
        return false;
    }
    let ctx = Ctx::new(&pk[..N]);
    let (md, mut tree, mut leaf) = split_digest(&h_msg(&sig[..N], pk, message));
    let mut node = fors_pk_from_sig(&ctx, &sig[N..HT_OFFSET], &md, tree, leaf);
    for (layer, block) in sig[HT_OFFSET..].chunks_exact(XMSS_BYTES).enumerate() {
        node = xmss_root_from_sig(&ctx, block, &node, layer as u8, tree, leaf);
        leaf = (tree & 511) as u32;
        tree >>= HP;
    }
    node == pk[N..]
}
