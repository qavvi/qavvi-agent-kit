/**
 * What every scheme shares: the program ids, the verifier of each scheme, discriminators, errors,
 * the account header, PDA derivation and account reads.
 *
 * Vector checks no signature. A signing scheme is a *verifier program*: a Vector account names its
 * verifier in its header, and the verifier's `Verify` instruction, right before Vector's `Advance`,
 * checks the signature. There is no scheme byte: the verifier's address is the scheme.
 *
 * Ported from the Vector TypeScript SDK (`sdk/ts/src/{account,address,signer}.ts` of
 * https://github.com/tiago18c/vector, branch airlock/multi-repo), Copyright (c) 2026 Blueshift
 * Labs Limited, MIT License. Rewritten for `@solana/kit`.
 */
import {
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type Rpc,
  type GetAccountInfoApi,
} from '@solana/kit';

import { fromBase64, readU16LE, readU32LE, readU64LE, sha256 } from './bytes.ts';
import { FALCON512_IDENTITY_LEN, FALCON512_PUBLIC_KEY_LEN, XMSS_IDENTITY_LEN, XMSS_PUBLIC_KEY_LEN, falcon512Identity, xmssIdentity } from './identity.ts';

// ── Programs ─────────────────────────────────────────────────────────

/** Vector, Airlock's devnet deployment (the build of branch airlock/multi-repo). Unaudited, devnet only. */
export const VECTOR_PROGRAM_ID: Address = address('DbtwJUKgyCDmYds6k1137Pq28hX9g12LtfCWLkDHAzib');
export const ED25519_VERIFIER: Address = address('HDNyTFV8Z7UKeyDiYbPGtcZu6GcpnXyhVvgDJ3tdvnEM');
export const FALCON512_VERIFIER: Address = address('BaBGKiGZxNxfSfeRTFHyYWh15m11bqEj4Dj6eRhhFqfU');
export const MLDSA44_VERIFIER: Address = address('6LoEpAAt7gL7o3QznFTBeCSAhMLWWhUShPsfvy1QjhFh');
export const XMSS_VERIFIER: Address = address('8g1iFffdk1rijdWT6dCTbnAdzB3FSc3bzeLAiUKcTrEp');
/**
 * The MAYO-2 verifier (post-quantum), also deployed on devnet. There is no MAYO-2 signer for
 * JavaScript, so it is not in the scheme table: an account of it decodes with `scheme: null` and this
 * `verifier`.
 */
export const MAYO2_VERIFIER: Address = address('FcSXVKRrNtx9VNKjUrk8JtFxLQGwqSnTFT74KTiEUAPq');
/**
 * NOT a usable scheme. The Winternitz verifier Airlock deployed for the previous Vector build was not
 * redeployed with the current one: it does not answer `Expand`, so `Initialize` and `Migrate` fail
 * for it and no account of it can exist. Upstream's own Winternitz verifier is not deployed. The
 * address is here only so that a judge can name it in a message. Use XMSS for a hash-based key.
 */
export const STALE_WINTERNITZ_VERIFIER: Address = address('4eXpvxRmPvGYrnMaLTvtr5jX4YNNTeqgMGqjwtBqwZvc');

export const INSTRUCTIONS_SYSVAR: Address = address('Sysvar1nstructions1111111111111111111111111');
export const SYSTEM_PROGRAM: Address = address('11111111111111111111111111111111');

export const ADVANCE_DISCRIMINATOR = 0;
export const PASSTHROUGH_DISCRIMINATOR = 1;
export const INITIALIZE_DISCRIMINATOR = 2;
export const WITHDRAW_DISCRIMINATOR = 3;
export const CLOSE_DISCRIMINATOR = 4;
export const INITIALIZE_NONCE_DISCRIMINATOR = 5;
export const CLOSE_NONCE_DISCRIMINATOR = 6;
export const MIGRATE_DISCRIMINATOR = 7;

/**
 * Vector's own errors (`ProgramError::Custom(code)` from the Vector program). A bad signature is
 * `MissingRequiredSignature`, from the verifier or from `Advance`. The verifiers have their own
 * custom codes, which start at 0 again: read a custom error together with the failing instruction's
 * program (`XmssError`).
 */
export const VectorError = {
  /** `advance` or `passthrough` ran inside another instruction. */
  NotTopLevel: 0,
  /** `passthrough`: no earlier `advance`, or the first one does not list a signer. */
  NotAdvanced: 1,
  /** `advance`, `closeNonce`: the nonce account belongs to another vector. */
  ForeignNonce: 2,
  /** `advance`, `closeNonce`: the nonce account was created in this slot. */
  FreshNonce: 3,
  /** `close`, `migrate`: the vector account was created or migrated in this slot. */
  FreshVector: 4,
  /** `advance`: the transaction's `validUntil` slot has passed. */
  Expired: 5,
  /** `advance`: an account is listed twice. It signs the transaction once. */
  ListedTwice: 6,
} as const;

/** The XMSS verifier's own errors (`Custom(code)` from the XMSS verifier program). */
export const XmssError = {
  /** The signature's leaf has signed before (it is below the account's leaf counter). */
  LeafUsed: 0,
  /** The tree's last leaf signed, and the key was not replaced. */
  TreeExhausted: 1,
} as const;

// ── Schemes ──────────────────────────────────────────────────────────

export type SchemeName = 'ed25519' | 'falcon512' | 'mldsa44' | 'xmss';

/** Everything a client needs to use one signing scheme. A scheme is identified by its verifier program. */
export interface Scheme {
  readonly name: SchemeName;
  /** For messages: `Falcon-512`, `ML-DSA-44`, ... */
  readonly label: string;
  /** The verifier program: header bytes 64..96 of every account of this scheme, and the program of its `Verify`. */
  readonly verifier: Address;
  /** True for Falcon-512, ML-DSA-44 and XMSS; false for Ed25519. */
  readonly postQuantum: boolean;
  /** Length of the public key its holder has. */
  readonly publicKeyLen: number;
  /**
   * Length of the identity: the key `Initialize` takes, which the address is derived from
   * (`identityOf`). Falcon-512: the 1,024-byte prepared key; XMSS: key + u32 leaf; others: the key.
   */
  readonly identityLen: number;
  /**
   * Bytes a finished account stores after its 112-byte header. Equal to `identityLen`, except
   * ML-DSA-44: its verifier appends the 20,544-byte expanded key on chain (21,856 in all).
   */
  readonly storedLen: number;
  /** Wire signature length, the tail of a `Verify`'s data. */
  readonly signatureLen: number;
  /** Length of the next key a `Verify` carries (XMSS: 45, key ‖ next leaf); 0 for a key that stays. */
  readonly nextKeyLen: number;
}

export const ED25519: Scheme = {
  name: 'ed25519', label: 'Ed25519', verifier: ED25519_VERIFIER, postQuantum: false,
  publicKeyLen: 32, identityLen: 32, storedLen: 32, signatureLen: 64, nextKeyLen: 0,
};
/** Falcon-512: 897-byte wire public key, stored prepared (1,024 bytes); 666-byte zero-padded signature. */
export const FALCON512: Scheme = {
  name: 'falcon512', label: 'Falcon-512', verifier: FALCON512_VERIFIER, postQuantum: true,
  publicKeyLen: FALCON512_PUBLIC_KEY_LEN, identityLen: FALCON512_IDENTITY_LEN, storedLen: FALCON512_IDENTITY_LEN, signatureLen: 666, nextKeyLen: 0,
};
/** ML-DSA-44 (FIPS 204, empty context): 1,312-byte key, expanded on chain to 21,856 stored bytes; 2,420-byte signature. */
export const MLDSA44: Scheme = {
  name: 'mldsa44', label: 'ML-DSA-44', verifier: MLDSA44_VERIFIER, postQuantum: true,
  publicKeyLen: 1312, identityLen: 1312, storedLen: 21856, signatureLen: 2420, nextKeyLen: 0,
};
/** DKKW25 XMSS, 256 leaves (not RFC 8391): 41-byte key, 1,037-byte signature; stores key + u32 next leaf. */
export const XMSS: Scheme = {
  name: 'xmss', label: 'XMSS', verifier: XMSS_VERIFIER, postQuantum: true,
  publicKeyLen: XMSS_PUBLIC_KEY_LEN, identityLen: XMSS_IDENTITY_LEN, storedLen: XMSS_IDENTITY_LEN, signatureLen: 1037, nextKeyLen: XMSS_IDENTITY_LEN,
};

export const SCHEMES: readonly Scheme[] = [ED25519, FALCON512, MLDSA44, XMSS];
export const SCHEMES_BY_NAME: Readonly<Record<SchemeName, Scheme>> = {
  ed25519: ED25519,
  falcon512: FALCON512,
  mldsa44: MLDSA44,
  xmss: XMSS,
};
/** Scheme name to verifier program address. */
export const VERIFIER_PROGRAM_IDS: Readonly<Record<SchemeName, Address>> = {
  ed25519: ED25519_VERIFIER,
  falcon512: FALCON512_VERIFIER,
  mldsa44: MLDSA44_VERIFIER,
  xmss: XMSS_VERIFIER,
};
/** Verifier program address to scheme name. */
export const SCHEME_BY_VERIFIER: Readonly<Record<string, SchemeName>> = Object.fromEntries(
  SCHEMES.map((s) => [s.verifier, s.name]),
);
/** The post-quantum schemes. */
export const PQ_SCHEMES: readonly SchemeName[] = ['falcon512', 'mldsa44', 'xmss'];

/** The verifier program of a scheme. */
export function verifierOf(scheme: SchemeName | Scheme): Address {
  return schemeOf(scheme).verifier;
}

/** The scheme a verifier program checks, or null for a verifier this kit does not know. */
export function schemeOfVerifier(verifier: string): Scheme | null {
  const name = SCHEME_BY_VERIFIER[verifier];
  return name ? SCHEMES_BY_NAME[name] : null;
}

/** Resolve a scheme by name, verifier address or descriptor. Throws for an unknown one. */
export function schemeOf(scheme: SchemeName | Scheme | string): Scheme {
  if (typeof scheme === 'object') return scheme;
  const s = SCHEMES_BY_NAME[scheme as SchemeName] ?? schemeOfVerifier(scheme);
  if (!s) throw new Error(`Unknown Vector scheme or verifier ${String(scheme)}`);
  return s;
}

/**
 * Whether a scheme is post-quantum. Takes a scheme name, a verifier program address or a descriptor;
 * false for Ed25519, for an unknown verifier, and for null or undefined.
 */
export function isPqScheme(scheme: SchemeName | Scheme | string | null | undefined): boolean {
  if (!scheme) return false;
  if (typeof scheme === 'object') return scheme.postQuantum;
  return (SCHEMES_BY_NAME[scheme as SchemeName] ?? schemeOfVerifier(scheme))?.postQuantum ?? false;
}

/**
 * The identity an account of `scheme` is created with, from the public key its holder has. Accepts
 * the identity itself too, so it is safe to call twice: Falcon-512 897 → 1,024 (`falcon512Identity`),
 * XMSS 41 → 45 (`xmssIdentity`), every other scheme the key as it is.
 */
export function identityOf(scheme: SchemeName | Scheme | string, publicKeyOrIdentity: Uint8Array): Uint8Array {
  const s = schemeOf(scheme);
  const key = publicKeyOrIdentity;
  if (key.length === s.identityLen) return Uint8Array.from(key);
  if (s.name === 'falcon512' && key.length === s.publicKeyLen) return falcon512Identity(key);
  if (s.name === 'xmss' && key.length === s.publicKeyLen) return xmssIdentity(key);
  throw new Error(`${s.label}: expected a ${s.publicKeyLen}-byte public key${s.identityLen !== s.publicKeyLen ? ` or a ${s.identityLen}-byte identity` : ''}, got ${key.length} bytes`);
}

// ── Account layout ───────────────────────────────────────────────────

/**
 * `nonce[32] ‖ seed[32] ‖ verifier[32] ‖ created u64 ‖ bump u8 ‖ system_bump u8 ‖ key_len u16 ‖ pad[4]`,
 * then the identity.
 */
export const VECTOR_HEADER_LEN = 112;
export const NONCE_OFFSET = 0;
export const SEED_OFFSET = 32;
/** Where the header names the verifier program: the account's scheme. */
export const VERIFIER_OFFSET = 64;
export const CREATED_OFFSET = 96;
export const BUMP_OFFSET = 104;
export const SYSTEM_BUMP_OFFSET = 105;
/** Length (u16 LE) of the key the account was given; what follows it in the identity is the verifier's. */
export const KEY_LEN_OFFSET = 106;
/** What one instruction may grow an account by. */
export const MAX_PERMITTED_DATA_INCREASE = 10_240;
/** The most a verifier's `Expand` adds to an identity in one answer (the runtime's return data limit). */
export const EXPAND_LEN = 1024;
export const VECTOR_PDA_SEED = new TextEncoder().encode('vector');
/** A nonce account: `nonce[32] ‖ vector[32] ‖ created slot u64`. */
export const NONCE_ACCOUNT_LEN = 72;

/** Total size of a finished account of a scheme: Falcon-512 1,136, ML-DSA-44 21,968, XMSS 157, Ed25519 144. */
export function vectorAccountLen(scheme: SchemeName | Scheme | string): number {
  return VECTOR_HEADER_LEN + schemeOf(scheme).storedLen;
}

export interface VectorAccount {
  /** What the next signature is made over: the last advance's message. All zero while the account is unfinished. */
  nonce: Uint8Array;
  /** `sha256(verifier ‖ identity)` of the verifier and key the account was created with: the PDA seed. A migration keeps it. */
  seed: Uint8Array;
  /** The verifier program named by the header (bytes 64..96): the program that checks this account's signatures. */
  verifier: Address;
  /**
   * The scheme of `verifier`, or null when this kit does not know the verifier. Null does not mean
   * "not a Vector account": it means a verifier outside `VERIFIER_PROGRAM_IDS` (MAYO-2, or someone's own).
   */
  scheme: SchemeName | null;
  /** The descriptor of `scheme`, or null for an unknown verifier. */
  schemeInfo: Scheme | null;
  /** True when `scheme` is Falcon-512, ML-DSA-44 or XMSS. False for Ed25519 and for an unknown verifier. */
  postQuantum: boolean;
  /** False while the nonce is all zero: `Initialize` (or a migration) has not finished the identity, and nothing acts for the account. */
  initialized: boolean;
  /** Slot the account was created in, or last migrated in. */
  created: bigint;
  bump: number;
  systemBump: number;
  /** Length of the key the account was given (header bytes 106..108). */
  keyLen: number;
  /** Everything stored after the header: the key, then whatever its verifier added (ML-DSA-44: the expanded key). */
  identity: Uint8Array;
  /**
   * The public key that signs next, where the stored form holds it: Ed25519 (32), ML-DSA-44 (1,312),
   * XMSS (41: the key held **now**, which differs from the first key after a rotation). Undefined for Falcon-512 (stored prepared) and for an unknown verifier.
   */
  currentKey?: Uint8Array;
  /** XMSS only: the lowest leaf that may sign next. */
  nextLeaf?: number;
}

/**
 * Decode a Vector account's data. The scheme comes from the verifier in the header. Throws only if
 * the data is shorter than the 112-byte header; check `initialized` and `scheme` on the result, and
 * check the account's owner yourself (`fetchVector` does).
 */
export function decodeVectorAccount(data: Uint8Array): VectorAccount {
  if (data.length < VECTOR_HEADER_LEN) {
    throw new Error(`Vector account data too short: ${data.length} < ${VECTOR_HEADER_LEN}`);
  }
  const verifier = getAddressDecoder().decode(data.subarray(VERIFIER_OFFSET, VERIFIER_OFFSET + 32));
  const s = schemeOfVerifier(verifier);
  const identity = data.slice(VECTOR_HEADER_LEN);
  const nonce = data.slice(0, 32);
  const account: VectorAccount = {
    nonce,
    seed: data.slice(SEED_OFFSET, SEED_OFFSET + 32),
    verifier,
    scheme: s?.name ?? null,
    schemeInfo: s,
    postQuantum: s?.postQuantum ?? false,
    initialized: nonce.some((b) => b !== 0),
    created: readU64LE(data, CREATED_OFFSET),
    bump: data[BUMP_OFFSET]!,
    systemBump: data[SYSTEM_BUMP_OFFSET]!,
    keyLen: readU16LE(data, KEY_LEN_OFFSET),
    identity,
  };
  if (s && identity.length >= s.identityLen) {
    if (s.name === 'xmss') {
      account.currentKey = identity.slice(0, XMSS_PUBLIC_KEY_LEN);
      account.nextLeaf = readU32LE(identity, XMSS_PUBLIC_KEY_LEN);
    } else if (s.name !== 'falcon512') {
      account.currentKey = identity.slice(0, s.publicKeyLen);
    }
  }
  return account;
}

// ── PDAs ─────────────────────────────────────────────────────────────

/** The PDA seed of the account of `verifier` and `identity`: `sha256(verifier ‖ identity)`. */
export function vectorSeed(verifier: Address | string, identity: Uint8Array): Uint8Array {
  return sha256(getAddressEncoder().encode(verifier as Address) as Uint8Array, identity);
}

/**
 * `["vector", sha256(verifier ‖ identity)]` under the program. Returns `[address, bump]`.
 *
 * `scheme` is a scheme name, a descriptor, or any verifier program address. For a known scheme
 * `identity` may also be the holder's public key (`identityOf` converts it); for an unknown verifier
 * it is used as given.
 */
export async function findVectorPda(
  programId: Address,
  scheme: SchemeName | Scheme | Address | string,
  identity: Uint8Array,
): Promise<readonly [Address, number]> {
  const known = typeof scheme === 'object' ? scheme : (SCHEMES_BY_NAME[scheme as SchemeName] ?? schemeOfVerifier(scheme));
  const verifier = known ? known.verifier : (scheme as Address);
  const id = known ? identityOf(known, identity) : identity;
  const [pda, bump] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [VECTOR_PDA_SEED, vectorSeed(verifier, id)],
  });
  return [pda, bump] as const;
}

/** The vector's system PDA, `[vector]` under the program: the wallet address that holds SOL. */
export async function findSystemPda(programId: Address, vector: Address): Promise<readonly [Address, number]> {
  const [pda, bump] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [getAddressEncoder().encode(vector)],
  });
  return [pda, bump] as const;
}

/** A vector's addresses, derived once. Every builder in this package takes one. */
export interface VectorRef {
  programId: Address;
  /** The scheme of the key that signs for the account **now** (after a migration: the new one). */
  scheme: Scheme;
  /** `scheme.verifier`. */
  verifier: Address;
  /** The identity `Initialize` (or `Migrate`) takes for this key (`identityOf`). */
  identity: Uint8Array;
  /** The Vector account (PDA). */
  vector: Address;
  /** Its system PDA: the wallet address that holds SOL and signs System transfers. */
  system: Address;
}

/**
 * Derive the Vector account and system PDA of a key. `publicKeyOrIdentity` is the holder's public
 * key (Falcon-512 897 bytes, ML-DSA-44 1,312, XMSS the **first** 41-byte key) or the
 * identity itself.
 */
export async function deriveVector(
  scheme: SchemeName | Scheme | string,
  publicKeyOrIdentity: Uint8Array,
  programId: Address = VECTOR_PROGRAM_ID,
): Promise<VectorRef> {
  const s = schemeOf(scheme);
  const identity = identityOf(s, publicKeyOrIdentity);
  const [vector] = await findVectorPda(programId, s, identity);
  const [system] = await findSystemPda(programId, vector);
  return { programId, scheme: s, verifier: s.verifier, identity, vector, system };
}

/**
 * The ref of an account that migrated to another key: it keeps the address of its first key, so the
 * address cannot be derived from the key that signs now. Name the account and the key it holds now.
 */
export async function vectorRefAt(
  vector: Address,
  scheme: SchemeName | Scheme | string,
  publicKeyOrIdentity: Uint8Array,
  programId: Address = VECTOR_PROGRAM_ID,
): Promise<VectorRef> {
  const s = schemeOf(scheme);
  const [system] = await findSystemPda(programId, vector);
  return { programId, scheme: s, verifier: s.verifier, identity: identityOf(s, publicKeyOrIdentity), vector, system };
}

/** `SHA256(nonce account's nonce ‖ vector's nonce)`: what a signer over a nonce account signs in place of its nonce. */
export function signedNonce(nonce: Uint8Array, vectorNonce: Uint8Array): Uint8Array {
  return sha256(nonce, vectorNonce);
}

export interface NonceAccount {
  nonce: Uint8Array;
  vector: Address;
  created: bigint;
}

export function decodeNonceAccount(data: Uint8Array): NonceAccount {
  if (data.length !== NONCE_ACCOUNT_LEN) throw new Error(`Nonce account data must be ${NONCE_ACCOUNT_LEN} bytes, got ${data.length}`);
  return { nonce: data.slice(0, 32), vector: getAddressDecoder().decode(data.subarray(32, 64)), created: readU64LE(data, 64) };
}

// ── Reads ────────────────────────────────────────────────────────────

export type FetchedVector = VectorAccount & { owner: Address; lamports: bigint; dataLength: number };

/**
 * Fetch and decode a Vector account (`confirmed` by default). `null` if it does not exist, is
 * shorter than a header (a 72-byte nonce account, for one), or, with `programIds`, is not owned by
 * one of them. The result's `scheme` is read from the header's verifier; it is `null` for a verifier
 * this kit does not know. An unfinished account is returned with `initialized: false`.
 */
export async function fetchVector(
  rpc: Rpc<GetAccountInfoApi>,
  vector: Address,
  opts: { commitment?: 'processed' | 'confirmed' | 'finalized'; programIds?: readonly string[] } = {},
): Promise<FetchedVector | null> {
  const { value } = await rpc
    .getAccountInfo(vector, { encoding: 'base64', commitment: opts.commitment ?? 'confirmed' })
    .send();
  if (!value) return null;
  if (opts.programIds && !opts.programIds.includes(value.owner)) return null;
  const data = fromBase64(value.data[0]);
  if (data.length < VECTOR_HEADER_LEN) return null;
  return { ...decodeVectorAccount(data), owner: value.owner, lamports: BigInt(value.lamports), dataLength: data.length };
}
