/**
 * From the public key a holder has to the key a Vector account is created with (its "identity"):
 * what `Initialize` takes and what the address is derived from.
 *
 * | Scheme     | Public key | Created with                                   |
 * | ---------- | ---------- | ---------------------------------------------- |
 * | Ed25519    | 32         | the key, 32                                    |
 * | Falcon-512 | 897        | the prepared key, 1,024 (`falcon512Identity`)  |
 * | ML-DSA-44  | 1,312      | the key, 1,312 (the verifier expands it on chain) |
 * | XMSS       | 41         | the first key, then leaf 0 as u32 LE, 45       |
 *
 * Ported from the Vector TypeScript SDK (`sdk/ts/src/schemes/{falcon512,xmss}.ts` of
 * https://github.com/tiago18c/vector, branch airlock/multi-repo), Copyright (c) 2026 Blueshift
 * Labs Limited, MIT License.
 */
import { concatBytes } from './bytes.ts';

// ── Falcon-512: the prepared key ─────────────────────────────────────
//
// As `solana-falcon512`'s `prepare_pubkey`: the key's polynomial `h` in Z_q[x]/(x^N + 1), evaluated
// at the N odd powers of PSI in bit-reversed order, each times 1/N. The account stores this form so
// that verifying does not redo the NTT. Nothing on chain checks it at `Initialize`: a wrong
// identity only strands the account.

/** Length of the Falcon-512 wire public key: a header byte, then 512 coefficients of 14 bits. */
export const FALCON512_PUBLIC_KEY_LEN = 897;
/** Length of the Falcon-512 identity: the prepared public key, 512 coefficients, u16 LE. */
export const FALCON512_IDENTITY_LEN = 1024;

const N = 512;
const Q = 12289;
const FALCON_PUBLIC_KEY_HEADER = 0x09;

function pow(base: number, exponent: number): number {
  let result = 1;
  for (; exponent > 0; exponent >>= 1) {
    if (exponent & 1) result = (result * base) % Q;
    base = (base * base) % Q;
  }
  return result;
}

let roots: number[] | undefined;
let nInv = 0;
function falconRoots(): number[] {
  if (roots) return roots;
  const indices = Array.from({ length: N }, (_, i) => i);
  /** The smallest psi with psi^N = -1 mod Q: a primitive 2N-th root of unity. */
  const psi = indices.find((p) => pow(p, N) === Q - 1)!;
  nInv = pow(N, Q - 2);
  roots = indices.map((i) => {
    let reversed = 0;
    for (let b = 0; b < 9; b++) if (i & (1 << b)) reversed |= 1 << (8 - b);
    return pow(psi, 2 * reversed + 1);
  });
  return roots;
}

/**
 * The identity of the account of an 897-byte Falcon-512 wire public key: its prepared form
 * (1,024 bytes), which `Initialize` takes and the account stores. Throws for bytes that are not a key.
 */
export function falcon512Identity(wirePublicKey: Uint8Array): Uint8Array {
  if (wirePublicKey.length !== FALCON512_PUBLIC_KEY_LEN || wirePublicKey[0] !== FALCON_PUBLIC_KEY_HEADER) {
    throw new Error('Not a Falcon-512 public key (897 bytes starting with 0x09)');
  }
  // 14 bits a coefficient, big-endian.
  const h = new Array<number>(N);
  let acc = 0;
  let bits = 0;
  let n = 0;
  for (let i = 1; i < wirePublicKey.length; i++) {
    acc = (acc << 8) | wirePublicKey[i]!;
    bits += 8;
    if (bits >= 14) {
      bits -= 14;
      const c = (acc >>> bits) & 0x3fff;
      if (c >= Q) throw new Error('Not a Falcon-512 public key (a coefficient is out of range)');
      h[n++] = c;
      acc &= (1 << bits) - 1;
    }
  }
  const prepared = new Uint8Array(FALCON512_IDENTITY_LEN);
  const r = falconRoots();
  for (let i = 0; i < N; i++) {
    const root = r[i]!;
    let sum = 0;
    for (let j = N - 1; j >= 0; j--) sum = (sum * root + h[j]!) % Q;
    const value = (sum * nInv) % Q;
    prepared[2 * i] = value & 0xff;
    prepared[2 * i + 1] = value >> 8;
  }
  return prepared;
}

// ── XMSS: key and leaf ───────────────────────────────────────────────

/** Length of an XMSS public key. */
export const XMSS_PUBLIC_KEY_LEN = 41;
/** Length of what an XMSS account stores: the key, then the lowest leaf that may sign next (u32 LE). */
export const XMSS_IDENTITY_LEN = 45;

/**
 * What an XMSS account stores: `publicKey` (41 bytes), then `nextLeaf`, the lowest leaf of it that
 * may sign next (u32 LE). A `Verify` signed with leaf `n` must carry the same key with `n + 1`, or
 * another key with 0.
 */
export function xmssNextKey(publicKey: Uint8Array, nextLeaf: number): Uint8Array {
  if (publicKey.length !== XMSS_PUBLIC_KEY_LEN) throw new Error(`An XMSS public key is ${XMSS_PUBLIC_KEY_LEN} bytes, got ${publicKey.length}`);
  if (!Number.isInteger(nextLeaf) || nextLeaf < 0 || nextLeaf > 0xffff_ffff) throw new Error('nextLeaf must fit a u32');
  const leaf = new Uint8Array(4);
  new DataView(leaf.buffer).setUint32(0, nextLeaf, true);
  return concatBytes(publicKey, leaf);
}

/** The identity an XMSS account is created with: its first key with every leaf unused (45 bytes). */
export function xmssIdentity(firstPublicKey: Uint8Array): Uint8Array {
  return xmssNextKey(firstPublicKey, 0);
}
