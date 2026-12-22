/**
 * Instruction builders and the instructions-sysvar serialization.
 *
 * Ported from the Vector TypeScript SDK (`sdk/ts/src/{signer,execute,instructions}.ts` of
 * https://github.com/tiago18c/vector, branch airlock/multi-repo),
 * Copyright (c) 2026 Blueshift Labs Limited, MIT License. Rewritten for
 * `@solana/kit`: every builder returns a Kit `Instruction`.
 */
import {
  AccountRole,
  getAddressDecoder,
  getAddressEncoder,
  isSignerRole,
  isWritableRole,
  type AccountMeta,
  type Address,
  type Instruction,
  type TransactionSigner,
} from '@solana/kit';

import { concatBytes, u64LE, writeU16LE } from './bytes.ts';
import {
  ADVANCE_DISCRIMINATOR,
  CLOSE_DISCRIMINATOR,
  CLOSE_NONCE_DISCRIMINATOR,
  EXPAND_LEN,
  INITIALIZE_DISCRIMINATOR,
  INITIALIZE_NONCE_DISCRIMINATOR,
  INSTRUCTIONS_SYSVAR,
  MAX_PERMITTED_DATA_INCREASE,
  MIGRATE_DISCRIMINATOR,
  PASSTHROUGH_DISCRIMINATOR,
  SYSTEM_PROGRAM,
  VECTOR_HEADER_LEN,
  WITHDRAW_DISCRIMINATOR,
  type VectorRef,
} from './scheme.ts';

/** Length of `advance` data after its discriminator: `validUntil`, a slot (u64 LE). */
export const VALID_UNTIL_LEN = 8;
/** A `validUntil` that never expires: `u64::MAX`. */
export const NEVER_EXPIRES = 0xffff_ffff_ffff_ffffn;
/** Most signers one `passthrough` takes (the runtime's signer limit per CPI). */
export const MAX_PASSTHROUGH_SIGNERS = 16;
/** Most accounts of one instruction a `passthrough` runs. */
export const MAX_PASSTHROUGH_INSTRUCTION_ACCOUNTS = 64;

export function validUntilBytes(validUntil: bigint | number = NEVER_EXPIRES): Uint8Array {
  const value = BigInt(validUntil);
  if (value < 0n || value > NEVER_EXPIRES) throw new Error('validUntil must fit a u64');
  return u64LE(value);
}

type Payer = Address | TransactionSigner;
function payerMeta(payer: Payer): AccountMeta {
  return typeof payer === 'string'
    ? { address: payer, role: AccountRole.WRITABLE_SIGNER }
    : ({ address: payer.address, role: AccountRole.WRITABLE_SIGNER, signer: payer } as AccountMeta);
}

// ── Initialize ───────────────────────────────────────────────────────

/** What `Initialize` and `Migrate` need to know about an account: a `VectorRef` has it all. */
export type InitializeTarget = Pick<VectorRef, 'programId' | 'verifier' | 'identity' | 'vector'> & {
  /** Bytes the finished account stores after its header. Default: the scheme's, or the identity's length. */
  scheme?: { storedLen: number };
};

/**
 * How many `initialize` calls an account takes. The program appends what the verifier's `Expand`
 * returns, at most 1,024 bytes an answer, while the account can still grow by a whole answer, and an
 * account grows 10,240 bytes an instruction. One call for every scheme except ML-DSA-44, whose
 * 21,968-byte account takes three.
 */
export function initializeCallCount(identityLen: number, storedLen: number = identityLen): number {
  const whole = VECTOR_HEADER_LEN + storedLen;
  let len = VECTOR_HEADER_LEN + identityLen;
  let limit = MAX_PERMITTED_DATA_INCREASE;
  for (let calls = 1; ; calls++) {
    while (len + EXPAND_LEN <= limit) {
      if (len === whole) return calls;
      len = Math.min(whole, len + EXPAND_LEN);
    }
    limit = len + MAX_PERMITTED_DATA_INCREASE;
  }
}

/**
 * Every `initialize` that creates the account of `ref`: the first carries `[2, ...identity]`, each
 * later one (`[2]`) lets the verifier add the next part. One instruction for every scheme except
 * ML-DSA-44, which takes three (one v1 transaction, about 1.1M CU). Anyone can send them, in one
 * transaction or several; until the last one the account's nonce is zero and nothing acts for it.
 * Accounts: `[payer (signer, writable), vector (writable), system program, verifier]`.
 */
export function getInitializeInstructions(ref: InitializeTarget, payer: Payer): Instruction[] {
  const accounts: AccountMeta[] = [
    payerMeta(payer),
    { address: ref.vector, role: AccountRole.WRITABLE },
    { address: SYSTEM_PROGRAM, role: AccountRole.READONLY },
    { address: ref.verifier, role: AccountRole.READONLY },
  ];
  const first: Instruction = {
    programAddress: ref.programId,
    accounts,
    data: concatBytes(Uint8Array.of(INITIALIZE_DISCRIMINATOR), ref.identity),
  };
  const later: Instruction = { programAddress: ref.programId, accounts, data: Uint8Array.of(INITIALIZE_DISCRIMINATOR) };
  const calls = initializeCallCount(ref.identity.length, ref.scheme?.storedLen ?? ref.identity.length);
  return [first, ...Array.from({ length: calls - 1 }, () => later)];
}

/**
 * `migrate`: give the account at `ref.vector` the key of `ref` (build it with `vectorRefAt`), of any
 * verifier. The address, the system PDA and all they hold stay. The first instruction is the
 * `Migrate` (`[7, ...identity]`, the vector account a signer): run it inside a passthrough signed by
 * the **current** key with `asSystem: false`. The rest, if any (ML-DSA-44), are plain `initialize`
 * calls for `post` or later transactions. The new key does not sign: make sure you can sign with it.
 * Refused in the slot the account was created or last migrated in (`FreshVector`).
 */
export function getMigrateInstructions(ref: InitializeTarget, payer: Payer): Instruction[] {
  const [first, ...later] = getInitializeInstructions(ref, payer);
  const accounts = first!.accounts!.map((m, i) => (i === 1 ? { address: m.address, role: AccountRole.WRITABLE_SIGNER } : m));
  return [
    { programAddress: ref.programId, accounts, data: concatBytes(Uint8Array.of(MIGRATE_DISCRIMINATOR), ref.identity) },
    ...later,
  ];
}

// ── Verify and Advance ───────────────────────────────────────────────

export interface AdvanceEntry {
  /** The Vector account that signs. */
  vector: Address;
  /** A nonce account of this vector to sign over instead of its own nonce. */
  nonceAccount?: Address;
}

export interface VerifyEntry extends AdvanceEntry {
  /** The verifier program of the account's scheme. */
  verifier: Address;
  /** What the account stores next, for a key that changes: XMSS 45 bytes. Omit for a key that stays. */
  nextKey?: Uint8Array;
  /** The scheme's wire signature over the message. */
  signature: Uint8Array;
}

/** What a `Verify` holds before its signature, which the message covers: `[0]`, or `[1, ...nextKey]`. */
export function verifyPrefix(nextKey?: Uint8Array): Uint8Array {
  return nextKey && nextKey.length > 0 ? concatBytes(Uint8Array.of(1), nextKey) : Uint8Array.of(0);
}

/**
 * A verifier's `Verify`. Accounts, both read-only: `[vector, message]`. The message is 32 bytes
 * used as an address; no account exists there. Data: `[0, ...signature]`, or
 * `[1, ...nextKey, ...signature]`. It means something only to the `Advance` right after it.
 */
export function getVerifyInstruction(entry: Pick<VerifyEntry, 'verifier' | 'vector' | 'nextKey' | 'signature'>, message: Uint8Array): Instruction {
  if (message.length !== 32) throw new Error('The message is 32 bytes');
  return {
    programAddress: entry.verifier,
    accounts: [
      { address: entry.vector, role: AccountRole.READONLY },
      { address: getAddressDecoder().decode(message), role: AccountRole.READONLY },
    ],
    data: concatBytes(verifyPrefix(entry.nextKey), entry.signature),
  };
}

/**
 * `advance` for one or more signers. Accounts: `[{vector (w), nonceAccount (w)?}..., instructions sysvar]`.
 * Data: `[0, validUntil u64 LE]` and nothing else: the signatures are in the `Verify`s right before it.
 * Top-level only.
 */
export function getAdvanceInstruction(
  programId: Address,
  entries: readonly AdvanceEntry[],
  validUntil?: bigint | number,
): Instruction {
  if (entries.length === 0) throw new Error('An advance needs at least one signer');
  const accounts: AccountMeta[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (seen.has(e.vector)) throw new Error(`${e.vector} is listed twice: an account signs a transaction once`);
    seen.add(e.vector);
    accounts.push({ address: e.vector, role: AccountRole.WRITABLE });
    if (e.nonceAccount) accounts.push({ address: e.nonceAccount, role: AccountRole.WRITABLE });
  }
  accounts.push({ address: INSTRUCTIONS_SYSVAR, role: AccountRole.READONLY });
  return {
    programAddress: programId,
    accounts,
    data: concatBytes(Uint8Array.of(ADVANCE_DISCRIMINATOR), validUntilBytes(validUntil)),
  };
}

/**
 * The instructions of an advance: the `Verify` of each signer, in order, then the `advance`. Put
 * them together, in this order, after the transaction's `pre` instructions. Every signer signed the
 * one `message` (`advanceMessage`).
 */
export function getAdvanceInstructions(
  programId: Address,
  message: Uint8Array,
  entries: readonly VerifyEntry[],
  validUntil?: bigint | number,
): Instruction[] {
  return [...entries.map((e) => getVerifyInstruction(e, message)), getAdvanceInstruction(programId, entries, validUntil)];
}

// ── Passthrough ──────────────────────────────────────────────────────

export interface PassthroughSigner {
  /** The Vector account (listed in the passthrough's accounts). */
  vector: Address;
  /** Its system PDA; required when `asSystem`. */
  system?: Address;
  /** Sign as the system PDA (for System transfers etc.) instead of the Vector account. */
  asSystem: boolean;
}

/** Shorthand: a `PassthroughSigner` from a `VectorRef`. */
export function passthroughSigner(ref: VectorRef, asSystem = true): PassthroughSigner {
  return { vector: ref.vector, system: ref.system, asSystem };
}

/**
 * `passthrough`: run `inner` with the listed vectors (or their system PDAs) as signers. The transaction's
 * first `advance` must come earlier and list every one. Accounts: `[instructions sysvar, vector...,
 * {program, accounts...}...]`. Data: `[1, n, system_flag × n, num_ixs, {num_accounts u8, data_len u16 LE, data}...]`.
 * Inner signer roles for the Vector signers are dropped (the program signs them in the CPI); the
 * passthrough's own account list never carries signer roles for them.
 */
export function getPassthroughInstruction(
  programId: Address,
  signers: readonly PassthroughSigner[],
  inner: readonly Instruction[],
): Instruction {
  if (signers.length === 0 || signers.length > MAX_PASSTHROUGH_SIGNERS) {
    throw new Error(`A passthrough takes 1 to ${MAX_PASSTHROUGH_SIGNERS} signers, got ${signers.length}`);
  }
  if (inner.length > 255) throw new Error(`Too many inner instructions: ${inner.length} (max 255)`);
  const accounts: AccountMeta[] = [{ address: INSTRUCTIONS_SYSVAR, role: AccountRole.READONLY }];
  const signing = new Set<string>();
  for (const s of signers) {
    accounts.push({ address: s.vector, role: AccountRole.READONLY });
    if (s.asSystem) {
      if (!s.system) throw new Error('asSystem needs the system PDA');
      signing.add(s.system);
    } else signing.add(s.vector);
  }
  const parts: Uint8Array[] = [
    Uint8Array.of(PASSTHROUGH_DISCRIMINATOR, signers.length, ...signers.map((s) => Number(s.asSystem)), inner.length),
  ];
  for (const ix of inner) {
    const metas = ix.accounts ?? [];
    const data = ix.data ?? new Uint8Array();
    if (metas.length > MAX_PASSTHROUGH_INSTRUCTION_ACCOUNTS) {
      throw new Error(`Inner instruction has too many accounts: ${metas.length} (max ${MAX_PASSTHROUGH_INSTRUCTION_ACCOUNTS})`);
    }
    if (data.length > 65535) throw new Error(`Inner instruction data too long: ${data.length} (max 65535)`);
    accounts.push({ address: ix.programAddress, role: AccountRole.READONLY });
    for (const m of metas) {
      const writable = isWritableRole(m.role);
      const signer = isSignerRole(m.role) && !signing.has(m.address);
      const meta: AccountMeta = { address: m.address, role: roleOf(signer, writable) };
      // Keep a TransactionSigner attached (e.g. a new account keypair) so Kit can sign with it.
      if (signer && 'signer' in m) (meta as AccountMeta & { signer: unknown }).signer = (m as { signer: unknown }).signer;
      accounts.push(meta);
    }
    const head = new Uint8Array(3);
    head[0] = metas.length;
    writeU16LE(head, data.length, 1);
    parts.push(head, Uint8Array.from(data));
  }
  return { programAddress: programId, accounts, data: concatBytes(...parts) };
}

function roleOf(signer: boolean, writable: boolean): AccountRole {
  return signer
    ? writable
      ? AccountRole.WRITABLE_SIGNER
      : AccountRole.READONLY_SIGNER
    : writable
      ? AccountRole.WRITABLE
      : AccountRole.READONLY;
}

// ── Withdraw / Close / CloseNonce / InitializeNonce ──────────────────

const vectorSigns = (vector: Address, writable: boolean): AccountMeta => ({
  address: vector,
  role: writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER,
});

/**
 * `withdraw` (run it inside a passthrough with `asSystem: false`): move `lamports` above the rent
 * from the Vector account itself (not the system PDA) to `receiver`.
 * Accounts: `[vector (signer, w), receiver (w)]`. Data: `[3, lamports u64 LE]`.
 */
export function getWithdrawInstruction(ref: Pick<VectorRef, 'programId' | 'vector'>, receiver: Address, lamports: bigint): Instruction {
  return {
    programAddress: ref.programId,
    accounts: [vectorSigns(ref.vector, true), { address: receiver, role: AccountRole.WRITABLE }],
    data: concatBytes(Uint8Array.of(WITHDRAW_DISCRIMINATOR), u64LE(lamports)),
  };
}

/**
 * `close` (inside a passthrough with `asSystem: false`): close the Vector account, sending its
 * lamports to `closeTo`. Not in the slot it was created or migrated in (`FreshVector`). Closing gives
 * up the address: anyone can create the account again for its first key.
 * Accounts: `[vector (signer, w), closeTo (w)]`. Data: `[4]`.
 */
export function getCloseInstruction(ref: Pick<VectorRef, 'programId' | 'vector'>, closeTo: Address): Instruction {
  return {
    programAddress: ref.programId,
    accounts: [vectorSigns(ref.vector, true), { address: closeTo, role: AccountRole.WRITABLE }],
    data: Uint8Array.of(CLOSE_DISCRIMINATOR),
  };
}

/**
 * `closeNonce` (inside a passthrough with `asSystem: false`): close one of the vector's nonce
 * accounts, sending its lamports to `closeTo`.
 * Accounts: `[vector (signer), nonceAccount (w), closeTo (w)]`. Data: `[6]`.
 */
export function getCloseNonceInstruction(ref: Pick<VectorRef, 'programId' | 'vector'>, nonceAccount: Address, closeTo: Address): Instruction {
  return {
    programAddress: ref.programId,
    accounts: [
      vectorSigns(ref.vector, false),
      { address: nonceAccount, role: AccountRole.WRITABLE },
      { address: closeTo, role: AccountRole.WRITABLE },
    ],
    data: Uint8Array.of(CLOSE_NONCE_DISCRIMINATOR),
  };
}

/** `initializeNonce`: make `nonceAccount` (created by System createAccount, owned by Vector, 72 bytes) a nonce account of `vector`. */
export function getInitializeNonceInstruction(programId: Address, nonceAccount: Address | TransactionSigner, vector: Address): Instruction {
  return {
    programAddress: programId,
    accounts: [payerMeta(nonceAccount), { address: vector, role: AccountRole.READONLY }],
    data: Uint8Array.of(INITIALIZE_NONCE_DISCRIMINATOR),
  };
}

// ── System transfer (so simple scripts need no extra package) ────────

/** System Program `Transfer` (discriminator 2, u64 LE lamports). `from` must sign (a Passthrough signs a system PDA). */
export function getSystemTransferInstruction(from: Address | TransactionSigner, to: Address, lamports: bigint): Instruction {
  const data = new Uint8Array(12);
  data[0] = 2;
  data.set(u64LE(lamports), 4);
  return {
    programAddress: SYSTEM_PROGRAM,
    accounts: [payerMeta(from), { address: to, role: AccountRole.WRITABLE }],
    data,
  };
}

// ── Instructions sysvar ──────────────────────────────────────────────

/**
 * Message-level account flags, as the runtime writes them into the instructions sysvar: each
 * address's roles merged over every instruction, and the fee payer a writable signer.
 * (Like the reference SDK, this does not model the runtime's demotion of reserved accounts or
 * invoked program ids to read-only; avoid marking those writable in a Vector transaction.)
 */
export function promoteToMessageFlags(instructions: readonly Instruction[], feePayer?: Address): Instruction[] {
  const flags = new Map<string, { signer: boolean; writable: boolean }>();
  if (feePayer) flags.set(feePayer, { signer: true, writable: true });
  for (const ix of instructions) {
    for (const m of ix.accounts ?? []) {
      const f = flags.get(m.address);
      const signer = isSignerRole(m.role);
      const writable = isWritableRole(m.role);
      if (f) {
        f.signer ||= signer;
        f.writable ||= writable;
      } else flags.set(m.address, { signer, writable });
    }
  }
  return instructions.map((ix) => ({
    programAddress: ix.programAddress,
    accounts: (ix.accounts ?? []).map((m) => {
      const f = flags.get(m.address)!;
      return { address: m.address, role: roleOf(f.signer, f.writable) };
    }),
    data: ix.data ?? new Uint8Array(),
  }));
}

/**
 * One instruction as the instructions sysvar holds it: `u16 num_accounts, {u8 flags (1 signer |
 * 2 writable), pubkey}..., program id, u16 data_len, data`. Flags are taken from the roles as given.
 */
export function serializeSysvarInstruction(ix: Instruction): Uint8Array {
  const enc = getAddressEncoder();
  const metas = ix.accounts ?? [];
  const data = ix.data ?? new Uint8Array();
  const buf = new Uint8Array(2 + 33 * metas.length + 32 + 2 + data.length);
  writeU16LE(buf, metas.length, 0);
  let off = 2;
  for (const m of metas) {
    buf[off++] = (isSignerRole(m.role) ? 1 : 0) | (isWritableRole(m.role) ? 2 : 0);
    buf.set(enc.encode(m.address), off);
    off += 32;
  }
  buf.set(enc.encode(ix.programAddress), off);
  off += 32;
  writeU16LE(buf, data.length, off);
  buf.set(data, off + 2);
  return buf;
}

/**
 * Serialize instructions in the instructions-sysvar layout
 * (`solana_instructions_sysvar::construct_instructions_data`): `u16 count, u16 offset × count,
 * {u16 num_accounts, {u8 flags (1 signer | 2 writable), pubkey}..., program id, u16 data_len, data}...,
 * u16 current index` (written as 0 here). Flags are taken from the roles as given; pass the output of
 * {@link promoteToMessageFlags} to match the runtime.
 */
export function constructInstructionsData(instructions: readonly Instruction[]): Uint8Array {
  const enc = getAddressEncoder();
  let total = 2 + 2 * instructions.length + 2;
  for (const ix of instructions) total += 2 + 33 * (ix.accounts?.length ?? 0) + 32 + 2 + (ix.data?.length ?? 0);
  const buf = new Uint8Array(total);
  writeU16LE(buf, instructions.length, 0);
  let off = 2 + 2 * instructions.length;
  instructions.forEach((ix, i) => {
    writeU16LE(buf, off, 2 + 2 * i);
    const metas = ix.accounts ?? [];
    writeU16LE(buf, metas.length, off);
    off += 2;
    for (const m of metas) {
      buf[off++] = (isSignerRole(m.role) ? 1 : 0) | (isWritableRole(m.role) ? 2 : 0);
      buf.set(enc.encode(m.address), off);
      off += 32;
    }
    buf.set(enc.encode(ix.programAddress), off);
    off += 32;
    const data = ix.data ?? new Uint8Array();
    writeU16LE(buf, data.length, off);
    off += 2;
    buf.set(data, off);
    off += data.length;
  });
  writeU16LE(buf, 0, off);
  return buf;
}
