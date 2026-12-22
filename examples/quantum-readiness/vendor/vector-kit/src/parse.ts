/**
 * Judge-side parsing of Vector transactions. Pure functions over a `LandedTx`: no RPC.
 *
 * Vector logs nothing, so a judge learns everything from the instruction layout:
 * - an `Advance` is a top-level instruction of a Vector program whose data is `[0, validUntil u64 LE]`;
 *   its accounts are `[vector (each optionally followed by a nonce account)..., instructions sysvar]`;
 * - right before it come the `Verify`s, one per signing account, in the same order. A `Verify` is an
 *   instruction of the account's verifier program: accounts `[vector, message, ...]`, data
 *   `[0, ...signature]` or `[1, ...nextKey, ...signature]`. The verifier program is the scheme;
 * - a `Passthrough` starts with 1: `[1, n, system_flag × n, ...]`, accounts `[sysvar, vector × n, ...]`;
 *   every CPI below it is in `inner`;
 * - a `Migrate` (an account takes another key and verifier) is a CPI of a passthrough back into the
 *   Vector program, data `[7, ...newKey]`, accounts `[payer, vector, system program, verifier]`.
 *
 * In a transaction that succeeded, the Vector program has checked that each `Verify` is of the
 * program its account's header names, on that account, and that they all name the message this
 * transaction makes. So for a landed, successful transaction the scheme of each signer is the
 * scheme of its `Verify`'s program. To cross-check against the chain, `fetchVector` reads the
 * header's verifier (it changes only if the account later migrates to another key).
 */
import { getAddressEncoder, AccountRole, type Address, type Instruction } from '@solana/kit';

import type { InnerInstruction, LandedInstruction, LandedTx } from './landed.ts';
import { readU64LE } from './bytes.ts';
import { transactionMessage, type MessageSigner } from './message.ts';
import {
  ADVANCE_DISCRIMINATOR,
  MIGRATE_DISCRIMINATOR,
  PASSTHROUGH_DISCRIMINATOR,
  SYSTEM_PROGRAM,
  findSystemPda,
  schemeOfVerifier,
  type SchemeName,
} from './scheme.ts';

/** A verifier's `Verify` that an `Advance` takes as the signature of one of its accounts. */
export interface ParsedVerify {
  instructionIndex: number;
  /** The verifier program: the scheme. */
  verifier: string;
  /** The scheme of `verifier`, or null for a verifier this kit does not know. */
  scheme: SchemeName | null;
  /** True for Falcon-512, ML-DSA-44 and XMSS. False for Ed25519 and for an unknown verifier. */
  postQuantum: boolean;
  /** The Vector account it is on (its first account). */
  vector: string;
  /** The message it names (its second account, an address with no account behind it): what the key signed. */
  message: string;
  /** The same 32 bytes. */
  messageBytes: Uint8Array;
  /** First data byte: 0 the key stays, 1 a next key follows. */
  flag: number;
  /**
   * What the account stores after this transaction (XMSS: key ‖ next leaf u32 LE, 45 bytes). Null when the key stays, and when `flag` is 1 but the verifier is
   * unknown (the split between next key and signature is then not known).
   */
  nextKey: Uint8Array | null;
  /** Bytes of signature in the data (for an unknown verifier with a next key: next key and signature together). */
  signatureLength: number;
  dataLength: number;
}

/** One signer of an advance: its account, the nonce account it signed over (if any), and its `Verify`. */
export interface ParsedAdvanceSigner {
  vector: string;
  /** The nonce account listed right after the vector, or null when it signed over its own nonce. */
  nonceAccount: string | null;
  verify: ParsedVerify;
  /** `verify.verifier`. */
  verifier: string;
  /** `verify.scheme`: the signer's scheme, from the program of its `Verify`. */
  scheme: SchemeName | null;
  postQuantum: boolean;
}

export interface ParsedAdvance {
  instructionIndex: number;
  programId: string;
  /** Every account before the instructions sysvar, as listed: vectors, each optionally followed by a nonce account. */
  accounts: string[];
  /**
   * The signing Vector accounts, in signing order. When the `Verify`s could not be matched
   * (`signers` is empty) this is every account before the sysvar, nonce accounts included.
   */
  vectors: string[];
  /**
   * Each signer with its `Verify`, in order. Empty when the instructions before the advance are not
   * one `Verify` per account in order, which the program refuses: such a transaction failed.
   */
  signers: ParsedAdvanceSigner[];
  /** The message every `Verify` names (base58), or null when they do not agree or could not be matched. */
  message: string | null;
  /** The same 32 bytes: every signer's nonce after the transaction (for a signer over its own nonce). */
  messageBytes: Uint8Array | null;
  /** Last slot the transaction may land in; `18446744073709551615n` = never expires. */
  validUntil: bigint;
  dataLength: number;
}

export interface ParsedPassthrough {
  instructionIndex: number;
  programId: string;
  /** Who it signs as: the Vector account, or (asSystem) that account's system PDA (`findSystemPda`, `passthroughAuthorities`). */
  signers: { vector: string; asSystem: boolean }[];
  /** Instructions as declared in the passthrough's data (what it asked to run). */
  wrapped: { programId: string; accounts: string[]; data: Uint8Array }[];
  /** Every CPI executed below this passthrough, with stack heights (2 = wrapped instructions). */
  inner: InnerInstruction[];
}

export interface ParsedVectorTransaction {
  /** Every top-level `Advance`. The program lets at most one succeed, so a judge wants exactly one. */
  advances: ParsedAdvance[];
  passthroughs: ParsedPassthrough[];
  /** Every `Verify` matched to an advance, in transaction order. */
  verifies: ParsedVerify[];
  /** Union of the vectors of every advance, in order of first appearance. */
  signers: string[];
}

function parseVerify(ix: LandedInstruction): ParsedVerify | null {
  if (ix.accounts.length < 2 || ix.data.length < 1 || ix.data[0]! > 1) return null;
  const scheme = schemeOfVerifier(ix.programId);
  const flag = ix.data[0]!;
  let nextKey: Uint8Array | null = null;
  let signatureLength = ix.data.length - 1;
  if (flag === 1 && scheme) {
    if (!scheme.nextKeyLen || ix.data.length < 1 + scheme.nextKeyLen) return null;
    nextKey = ix.data.slice(1, 1 + scheme.nextKeyLen);
    signatureLength -= scheme.nextKeyLen;
  }
  let messageBytes: Uint8Array;
  try {
    messageBytes = Uint8Array.from(getAddressEncoder().encode(ix.accounts[1] as Address));
  } catch {
    return null;
  }
  return {
    instructionIndex: ix.index,
    verifier: ix.programId,
    scheme: scheme?.name ?? null,
    postQuantum: scheme?.postQuantum ?? false,
    vector: ix.accounts[0]!,
    message: ix.accounts[1]!,
    messageBytes,
    flag,
    nextKey,
    signatureLength,
    dataLength: ix.data.length,
  };
}

/**
 * Pair the accounts of an advance with the `Verify`s right before it. The program takes as many
 * `Verify`s as there are accounts that are not nonce accounts; a parser does not see account data, so
 * it tries each count and keeps the one where every `Verify` is on its vector, in order.
 */
function matchSigners(tx: LandedTx, index: number, accounts: string[], vectorProgramIds: readonly string[]): ParsedAdvanceSigner[] {
  for (let n = accounts.length; n >= 1; n--) {
    if (n > index) continue;
    const verifies: ParsedVerify[] = [];
    for (let i = index - n; i < index; i++) {
      const ix = tx.instructions[i]!;
      const v = vectorProgramIds.includes(ix.programId) ? null : parseVerify(ix);
      if (!v) break;
      verifies.push(v);
    }
    if (verifies.length !== n) continue;
    const signers: ParsedAdvanceSigner[] = [];
    let p = 0;
    let nonces = accounts.length - n;
    for (let j = 0; j < n && p < accounts.length; j++) {
      const v = verifies[j]!;
      if (accounts[p] !== v.vector) break;
      p++;
      let nonceAccount: string | null = null;
      const nextVector = verifies[j + 1]?.vector;
      if (nonces > 0 && p < accounts.length && accounts[p] !== nextVector) {
        nonceAccount = accounts[p]!;
        p++;
        nonces--;
      }
      signers.push({ vector: v.vector, nonceAccount, verify: v, verifier: v.verifier, scheme: v.scheme, postQuantum: v.postQuantum });
    }
    if (signers.length === n && p === accounts.length) return signers;
  }
  return [];
}

/**
 * Find every top-level `Advance` and `Passthrough` of one of `vectorProgramIds`, and the `Verify`s
 * each advance takes. Malformed ones are skipped. Works on failed transactions too; check `tx.err`.
 */
export function parseVectorTransaction(tx: LandedTx, vectorProgramIds: readonly string[]): ParsedVectorTransaction {
  const advances: ParsedAdvance[] = [];
  const passthroughs: ParsedPassthrough[] = [];
  for (const ix of tx.instructions) {
    if (!vectorProgramIds.includes(ix.programId) || ix.data.length === 0) continue;
    if (ix.data[0] === ADVANCE_DISCRIMINATOR && ix.data.length === 9 && ix.accounts.length >= 2) {
      const accounts = ix.accounts.slice(0, -1);
      const signers = matchSigners(tx, ix.index, accounts, vectorProgramIds);
      const messages = new Set(signers.map((s) => s.verify.message));
      advances.push({
        instructionIndex: ix.index,
        programId: ix.programId,
        accounts,
        vectors: signers.length ? signers.map((s) => s.vector) : accounts,
        signers,
        message: messages.size === 1 ? [...messages][0]! : null,
        messageBytes: messages.size === 1 ? signers[0]!.verify.messageBytes : null,
        validUntil: readU64LE(ix.data, 1),
        dataLength: ix.data.length,
      });
    } else if (ix.data[0] === PASSTHROUGH_DISCRIMINATOR && ix.data.length >= 3) {
      const n = ix.data[1]!;
      if (ix.data.length < 3 + n || ix.accounts.length < 1 + n) continue;
      const signers = Array.from({ length: n }, (_, i) => ({ vector: ix.accounts[1 + i]!, asSystem: ix.data[2 + i] === 1 }));
      passthroughs.push({
        instructionIndex: ix.index,
        programId: ix.programId,
        signers,
        wrapped: parseWrapped(ix.data.subarray(2 + n), ix.accounts.slice(1 + n)),
        inner: ix.inner,
      });
    }
  }
  const seen = new Set<string>();
  for (const a of advances) for (const v of a.vectors) seen.add(v);
  return { advances, passthroughs, verifies: advances.flatMap((a) => a.signers.map((s) => s.verify)), signers: [...seen] };
}

/**
 * The addresses a passthrough signs as, in the order of its `signers`: the Vector account itself, or
 * (asSystem) its system PDA. Async because it derives the PDAs.
 */
export async function passthroughAuthorities(passthrough: ParsedPassthrough): Promise<{ vector: string; asSystem: boolean; address: string }[]> {
  return Promise.all(
    passthrough.signers.map(async (s) => ({
      ...s,
      address: s.asSystem ? (await findSystemPda(passthrough.programId as Address, s.vector as Address))[0] : s.vector,
    })),
  );
}

/** A `Migrate` that ran: an account was given another key, under `verifier`. */
export interface ParsedMigration {
  /** Index of the passthrough (top-level instruction) it ran in. */
  instructionIndex: number;
  programId: string;
  /** The Vector account that changed key. Its address and system PDA stay. */
  vector: string;
  payer: string;
  /** The verifier program the account names from now on. */
  verifier: string;
  /** The scheme of `verifier`, or null for a verifier this kit does not know. */
  scheme: SchemeName | null;
  postQuantum: boolean;
  /** The key it was given, as `Migrate` took it (the identity: Falcon-512 1,024 bytes, ML-DSA-44 1,312, XMSS 45). */
  key: Uint8Array;
}

/**
 * Every `Migrate` executed below the passthroughs of a transaction. The program only runs one for an
 * account the passthrough signs as (as the Vector account, not its system PDA), so in a successful
 * transaction each of these was authorised by the key the account held before: the signer of the
 * advance with the same `vector`, whose `scheme` is the scheme it migrated **from**.
 *
 * A migration to ML-DSA-44 is finished by two more `Initialize` calls, in this transaction or later:
 * read the account (`fetchVector`) and check `initialized` and `verifier` to know it is complete.
 */
export function findMigrations(parsed: Pick<ParsedVectorTransaction, 'passthroughs'>): ParsedMigration[] {
  const out: ParsedMigration[] = [];
  for (const p of parsed.passthroughs) {
    for (const ix of p.inner) {
      if (ix.programId !== p.programId || ix.data[0] !== MIGRATE_DISCRIMINATOR || ix.accounts.length < 4) continue;
      const scheme = schemeOfVerifier(ix.accounts[3]!);
      out.push({
        instructionIndex: p.instructionIndex,
        programId: p.programId,
        payer: ix.accounts[0]!,
        vector: ix.accounts[1]!,
        verifier: ix.accounts[3]!,
        scheme: scheme?.name ?? null,
        postQuantum: scheme?.postQuantum ?? false,
        key: ix.data.slice(1),
      });
    }
  }
  return out;
}

const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111';

/**
 * The top-level instructions of a landed transaction as Kit instructions, with the flags the
 * instructions sysvar gives each account: signer and writable as the message header declares them,
 * except that an account some top-level instruction invokes as its program is read-only (the runtime
 * demotes it, unless the upgradeable loader is among the transaction's accounts). The runtime also
 * demotes reserved addresses (sysvars, built-in programs); this does not, so a transaction that
 * declares one of those writable recomputes to a different message.
 */
export function landedInstructions(tx: LandedTx): Instruction[] {
  const loaderPresent = tx.accountKeys.some((k) => k.address === UPGRADEABLE_LOADER);
  const invoked = new Set(tx.instructions.map((ix) => ix.programId));
  const roles = new Map(
    tx.accountKeys.map((k) => {
      const writable = k.writable && (loaderPresent || !invoked.has(k.address));
      return [
        k.address,
        k.signer ? (writable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : writable ? AccountRole.WRITABLE : AccountRole.READONLY,
      ] as const;
    }),
  );
  return tx.instructions.map((ix) => ({
    programAddress: ix.programId as Address,
    accounts: ix.accounts.map((a) => ({ address: a as Address, role: roles.get(a) ?? AccountRole.READONLY })),
    data: ix.data,
  }));
}

/**
 * Recompute the message of a landed transaction's advance, the way the program does. `nonces` are
 * what each signer signed over, in the advance's order: the nonce its Vector account held **before**
 * the transaction (for a signer over a nonce account: `signedNonce(nonceAccount.nonce, vector.nonce)`).
 * A landed transaction does not carry them, so a judge that wants this check reads the accounts
 * before the player sends. The next keys come from the `Verify`s.
 *
 * The result equals `advance.messageBytes` for every transaction that succeeded (the program
 * enforces it), so this is a cross-check of the judge's own inputs, not a security check. Returns
 * null when the `Verify`s could not be matched, or one carries a next key for a verifier this kit
 * does not know.
 */
export function recomputeAdvanceMessage(tx: LandedTx, advance: ParsedAdvance, nonces: readonly Uint8Array[]): Uint8Array | null {
  if (advance.signers.length === 0 || nonces.length !== advance.signers.length) return null;
  if (advance.signers.some((s) => s.verify.flag === 1 && !s.verify.nextKey)) return null;
  const signers: MessageSigner[] = advance.signers.map((s, i) => ({ nonce: nonces[i]!, nextKey: s.verify.nextKey ?? undefined }));
  // The instruction list holds the sysvar's flags already; no fee payer is passed, so nothing is promoted further.
  return transactionMessage(landedInstructions(tx), advance.instructionIndex, signers);
}

function parseWrapped(data: Uint8Array, accounts: string[]): ParsedPassthrough['wrapped'] {
  const out: ParsedPassthrough['wrapped'] = [];
  const count = data[0] ?? 0;
  let off = 1;
  let acc = 0;
  for (let i = 0; i < count; i++) {
    if (off + 3 > data.length) break;
    const numAccounts = data[off]!;
    const len = data[off + 1]! | (data[off + 2]! << 8);
    off += 3;
    const programId = accounts[acc] ?? '?';
    out.push({ programId, accounts: accounts.slice(acc + 1, acc + 1 + numAccounts), data: data.slice(off, off + len) });
    acc += 1 + numAccounts;
    off += len;
  }
  return out;
}

// ── Questions a judge asks about `inner` ─────────────────────────────

export interface SystemTransfer {
  from: string;
  to: string;
  lamports: bigint;
  stackHeight: number;
  kind: 'transfer' | 'transferWithSeed';
}

/** Every System Program `Transfer` (2) and `TransferWithSeed` (11) among `inner`. */
export function findSystemTransfers(inner: readonly InnerInstruction[]): SystemTransfer[] {
  const out: SystemTransfer[] = [];
  for (const ix of inner) {
    if (ix.programId !== SYSTEM_PROGRAM || ix.data.length < 12) continue;
    const tag = ix.data[0]! | (ix.data[1]! << 8) | (ix.data[2]! << 16) | (ix.data[3]! << 24);
    if (tag === 2 && ix.accounts.length >= 2) {
      out.push({ from: ix.accounts[0]!, to: ix.accounts[1]!, lamports: readU64LE(ix.data, 4), stackHeight: ix.stackHeight, kind: 'transfer' });
    } else if (tag === 11 && ix.accounts.length >= 3) {
      out.push({ from: ix.accounts[0]!, to: ix.accounts[2]!, lamports: readU64LE(ix.data, 4), stackHeight: ix.stackHeight, kind: 'transferWithSeed' });
    }
  }
  return out;
}

/** Distinct program ids invoked among `inner`, in order of first invocation. */
export function invokedPrograms(inner: readonly InnerInstruction[]): string[] {
  return [...new Set(inner.map((ix) => ix.programId))];
}

/** The deepest stack height among `inner` (1 if empty: only the top-level instruction ran). */
export function maxStackHeight(inner: readonly InnerInstruction[]): number {
  return inner.reduce((m, ix) => Math.max(m, ix.stackHeight), 1);
}

export interface MintToCall {
  programId: string;
  kind: 'mintTo' | 'mintToChecked';
  mint: string;
  destination: string;
  authority: string;
  amount: bigint;
  stackHeight: number;
}

/** SPL Token / Token-2022 `MintTo` (7) and `MintToChecked` (14) among `inner` (accounts `[mint, destination, authority]`). */
export function findMintTo(inner: readonly InnerInstruction[], tokenProgramIds: readonly string[] = TOKEN_PROGRAMS): MintToCall[] {
  const out: MintToCall[] = [];
  for (const ix of inner) {
    if (!tokenProgramIds.includes(ix.programId) || ix.data.length < 9 || ix.accounts.length < 3) continue;
    const kind = ix.data[0] === 7 ? 'mintTo' : ix.data[0] === 14 ? 'mintToChecked' : null;
    if (!kind) continue;
    out.push({
      programId: ix.programId,
      kind,
      mint: ix.accounts[0]!,
      destination: ix.accounts[1]!,
      authority: ix.accounts[2]!,
      amount: readU64LE(ix.data, 1),
      stackHeight: ix.stackHeight,
    });
  }
  return out;
}

export const TOKEN_PROGRAMS: readonly string[] = [
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
];

/** Inner instructions of the top-level instruction at `index` (empty if none). */
export function innerOf(tx: LandedTx, index: number): InnerInstruction[] {
  return tx.instructions[index]?.inner ?? [];
}
