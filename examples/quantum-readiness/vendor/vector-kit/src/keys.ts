/**
 * Key generation and signing for the post-quantum schemes, exactly as the Vector SDK does it:
 *
 * - Falcon-512: `@noble/post-quantum` `falcon512` (compressed detached signature, NOT
 *   `falcon512padded`), over `"vector:" ‖ message`, zero-padded to 666 bytes.
 * - ML-DSA-44: `@noble/post-quantum` `ml_dsa44`, pure mode, empty context, over `"vector:" ‖ message`.
 * - XMSS: `@blueshift-gg/solana-xmss` over `SHA256("vector:" ‖ message)`. A key has 256 leaves;
 *   every `Verify` carries the key and the leaf after the one that signs.
 * - Winternitz one-time keys (`@blueshift-gg/solana-winternitz`) are here for programs of your own
 *   that verify them. Winternitz is NOT a Vector scheme on this deployment: no verifier for it works
 *   with the deployed Vector program (see `STALE_WINTERNITZ_VERIFIER`).
 *
 * `message` is the 32-byte message of the transaction (`advanceMessage`), the same for every signer.
 *
 * Ported from the Vector TypeScript SDK (`sdk/ts/src/schemes/*.ts` of
 * https://github.com/tiago18c/vector, branch airlock/multi-repo),
 * Copyright (c) 2026 Blueshift Labs Limited, MIT License.
 *
 * Unaudited cryptography on unaudited programs: devnet only.
 */
import { falcon512 } from '@noble/post-quantum/falcon.js';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { SecretKey as WinternitzSecretKey } from '@blueshift-gg/solana-winternitz/hazmat';
import { SecretKey as XmssSecretKey } from '@blueshift-gg/solana-xmss/hazmat';
import { Signature as WinternitzSignature, VerifyingKey as WinternitzVerifyingKey } from '@blueshift-gg/solana-winternitz';
import { Signature as XmssSignature, VerifyingKey as XmssVerifyingKey } from '@blueshift-gg/solana-xmss';

import { randomFill } from './bytes.ts';
import { signedDigest, signedMessage } from './message.ts';
import { FALCON512, MLDSA44 } from './scheme.ts';

// ── Falcon-512 ───────────────────────────────────────────────────────

export const FALCON_SECRET_KEY_LEN = 1281;
export const FALCON_SEED_LEN = 48;

export interface Falcon512Keypair {
  /** 1,281 bytes (`@noble/post-quantum` encoding). */
  secretKey: Uint8Array;
  /** 897-byte wire public key. The Vector identity is its prepared form (`falcon512Identity`, 1,024 bytes). */
  publicKey: Uint8Array;
}

/** Generate a Falcon-512 keypair, deterministically from a 48-byte seed if given. */
export function falcon512Keygen(seed?: Uint8Array): Falcon512Keypair {
  const kp = seed ? falcon512.keygen(seed) : falcon512.keygen();
  return { secretKey: Uint8Array.from(kp.secretKey), publicKey: Uint8Array.from(kp.publicKey) };
}

/** Sign a transaction's message: `"vector:" ‖ message`, compressed detached signature zero-padded to 666 bytes. */
export function signMessageFalcon512(keypair: Pick<Falcon512Keypair, 'secretKey'>, message: Uint8Array): Uint8Array {
  const detached = falcon512.sign(signedMessage(message), keypair.secretKey);
  if (detached.length > FALCON512.signatureLen) {
    throw new Error(`Falcon-512 signature ${detached.length} B exceeds wire size ${FALCON512.signatureLen}`);
  }
  const out = new Uint8Array(FALCON512.signatureLen);
  out.set(detached, 0);
  return out;
}

/** Verify a 666-byte Vector Falcon signature offline (trailing zero padding is trimmed first). */
export function verifyMessageFalcon512(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  let end = signature.length;
  while (end > 0 && signature[end - 1] === 0) end--;
  try {
    return falcon512.verify(signature.subarray(0, end), signedMessage(message), publicKey);
  } catch {
    return false;
  }
}

// ── ML-DSA-44 ────────────────────────────────────────────────────────

export const MLDSA44_SECRET_KEY_LEN = 2560;
export const MLDSA44_SEED_LEN = 32;

export interface MlDsa44Keypair {
  /** 2,560 bytes. */
  secretKey: Uint8Array;
  /** 1,312 bytes: the Vector identity (the verifier expands it on chain). */
  publicKey: Uint8Array;
}

/** Generate an ML-DSA-44 keypair (FIPS 204), deterministically from a 32-byte seed if given. */
export function mldsa44Keygen(seed?: Uint8Array): MlDsa44Keypair {
  const kp = seed ? ml_dsa44.keygen(seed) : ml_dsa44.keygen();
  return { secretKey: Uint8Array.from(kp.secretKey), publicKey: Uint8Array.from(kp.publicKey) };
}

/** Sign a transaction's message: `"vector:" ‖ message`, pure ML-DSA-44, empty context, 2,420 bytes. */
export function signMessageMlDsa44(keypair: Pick<MlDsa44Keypair, 'secretKey'>, message: Uint8Array): Uint8Array {
  const sig = Uint8Array.from(ml_dsa44.sign(signedMessage(message), keypair.secretKey));
  if (sig.length !== MLDSA44.signatureLen) throw new Error(`ML-DSA-44 signature is ${sig.length} bytes`);
  return sig;
}

export function verifyMessageMlDsa44(publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return ml_dsa44.verify(signature, signedMessage(message), publicKey);
  } catch {
    return false;
  }
}

// ── Hash-based (XMSS; Winternitz keys for your own programs) ─────────

/**
 * A hash-based signer: `@blueshift-gg/solana-winternitz/signer` or `@blueshift-gg/solana-xmss/signer`
 * `SigningKey` (persistent, Bun, records each use before signing: use these for anything that
 * matters), or the in-memory signers below.
 */
export interface HashSigner {
  sign(message: Uint8Array): { toBytes(): Uint8Array };
  /** XMSS signers: refuse to sign below the account's leaf counter. */
  requireNextLeafAtLeast?(minimum: number): unknown;
  /**
   * XMSS signers: the leaf the next `sign` uses. The transaction must name the leaf after it, so
   * `buildVectorInstructions` reads this before anything signs. Both the persistent `SigningKey` and
   * `xmssKeygen()` have it.
   */
  nextLeaf?(): number;
}

/** Sign a transaction's message with an XMSS signer: `SHA256("vector:" ‖ message)`. */
export function signMessageHash(signer: HashSigner, message: Uint8Array): Uint8Array {
  return signer.sign(signedDigest(message)).toBytes();
}

/**
 * Verify a Winternitz or XMSS Vector signature offline over `SHA256("vector:" ‖ message)`, against
 * the 41-byte public key. Checks the maths only, not XMSS leaf freshness or Winternitz key reuse
 * (the verifier programs refuse those).
 */
export function verifyMessageHash(scheme: 'winternitz' | 'xmss', publicKey: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    if (scheme === 'winternitz') {
      WinternitzVerifyingKey.fromBytes(publicKey).verify(signedDigest(message), WinternitzSignature.fromBytes(signature));
    } else {
      XmssVerifyingKey.fromBytes(publicKey).verify(signedDigest(message), XmssSignature.fromBytes(signature));
    }
    return true;
  } catch {
    return false;
  }
}

/** The XMSS leaf a 1,037-byte signature used (its first 4 bytes, u32 big-endian, as the SDK reads it). */
export function xmssSignatureLeaf(signature: Uint8Array): number {
  return new DataView(signature.buffer, signature.byteOffset, 4).getUint32(0, false);
}

/**
 * An in-memory Winternitz one-time key, for programs of your own that verify Winternitz signatures.
 * Not a Vector key on this deployment. It refuses a second signature. Lost when the process exits.
 */
export interface WinternitzKey {
  /** 41-byte verifying key. */
  publicKey: Uint8Array;
  signer: HashSigner;
  /** True once it has signed. */
  readonly used: boolean;
  /** Raw secrets, to persist yourself. Never restore a key that has signed. */
  secrets: { secrets: Uint8Array; parameter: Uint8Array };
}

export function winternitzKeygen(): WinternitzKey {
  return wrapWinternitz(WinternitzSecretKey.generate(randomFill));
}

/** Restore an in-memory Winternitz key from its raw secrets (see the warning on `secrets`). */
export function winternitzFromSecrets(secrets: Uint8Array, parameter: Uint8Array): WinternitzKey {
  return wrapWinternitz(WinternitzSecretKey.fromSecrets(secrets, parameter));
}

function wrapWinternitz(key: WinternitzSecretKey): WinternitzKey {
  let used = false;
  return {
    publicKey: key.verifyingKey().toBytes(),
    get used() {
      return used;
    },
    secrets: { secrets: key.secrets, parameter: key.parameter },
    signer: {
      sign(message: Uint8Array) {
        if (used) throw new Error('This Winternitz key has already signed: a one-time key must never sign twice');
        used = true;
        return key.signAt(0, message, randomFill);
      },
    },
  };
}

/** An in-memory XMSS key (256 leaves). Tracks its next leaf in memory only. */
export interface XmssKey {
  /** 41-byte verifying key (root ‖ P). */
  publicKey: Uint8Array;
  signer: HashSigner & { requireNextLeafAtLeast(minimum: number): void; nextLeaf(): number };
  /** The next leaf this key will sign with. */
  readonly nextLeaf: number;
  secrets: { secrets: Uint8Array; parameter: Uint8Array };
}

export function xmssKeygen(): XmssKey {
  return wrapXmss(XmssSecretKey.generate(randomFill), 0);
}

/** Restore an in-memory XMSS key; `nextLeaf` must be above every leaf it ever signed with. */
export function xmssFromSecrets(secrets: Uint8Array, parameter: Uint8Array, nextLeaf: number): XmssKey {
  return wrapXmss(XmssSecretKey.fromSecrets(secrets, parameter), nextLeaf);
}

function wrapXmss(key: XmssSecretKey, startLeaf: number): XmssKey {
  let next = startLeaf;
  return {
    publicKey: key.verifyingKey().toBytes(),
    get nextLeaf() {
      return next;
    },
    secrets: { secrets: key.secrets, parameter: key.parameter },
    signer: {
      requireNextLeafAtLeast(minimum: number) {
        if (minimum > next) next = minimum;
      },
      nextLeaf() {
        return next;
      },
      sign(message: Uint8Array) {
        if (next >= XmssSecretKey.LEAVES) throw new Error('This XMSS tree is exhausted (256 leaves)');
        const leaf = next++;
        return key.signAt(leaf, message, randomFill);
      },
    },
  };
}

// ── Names from before the adapter design ─────────────────────────────
// The per-signer "digest" is gone: every signer signs the transaction's one message. These are the
// same functions under their earlier names.

/** @deprecated Use `signMessageFalcon512`. */
export const signDigestFalcon512 = signMessageFalcon512;
/** @deprecated Use `verifyMessageFalcon512`. */
export const verifyDigestFalcon512 = verifyMessageFalcon512;
/** @deprecated Use `signMessageMlDsa44`. */
export const signDigestMlDsa44 = signMessageMlDsa44;
/** @deprecated Use `verifyMessageMlDsa44`. */
export const verifyDigestMlDsa44 = verifyMessageMlDsa44;
/** @deprecated Use `signMessageHash`. */
export const signDigestHash = signMessageHash;
/** @deprecated Use `verifyMessageHash`. */
export const verifyDigestHash = verifyMessageHash;
