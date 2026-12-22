/**
 * A landed transaction, normalised from `getTransaction(signature, { encoding: 'base64',
 * maxSupportedTransactionVersion: 1 })`. Pure: no RPC here. `apps/api/src/lib/pq`'s
 * `loadLandedTransaction` fetches and calls `landedTransactionFromRpc`; `parseVectorTransaction`
 * reads the result.
 *
 * Works for legacy, v0 (lookup-table addresses come from `meta.loadedAddresses`) and v1.
 */
import {
  getBase58Decoder,
  getBase58Encoder,
  getCompiledTransactionMessageDecoder,
  getTransactionDecoder,
  decompileTransactionConfig,
} from '@solana/kit';

import { fromBase64 } from './bytes.ts';
import type { V1Config } from './transaction.ts';

export type TxVersion = 'legacy' | 0 | 1;

export interface LandedAccountKey {
  address: string;
  /** Signed the transaction (as declared by the message header). */
  signer: boolean;
  /** Declared writable by the message header (or loaded writable from a lookup table). The runtime may still demote reserved accounts and invoked programs. */
  writable: boolean;
}

/** A CPI executed below a top-level instruction. */
export interface InnerInstruction {
  programId: string;
  accounts: string[];
  data: Uint8Array;
  /** 2 = called directly by the top-level instruction, 3 = one level deeper, ... */
  stackHeight: number;
}

export interface LandedInstruction {
  /** Position among the top-level instructions. */
  index: number;
  programId: string;
  accounts: string[];
  data: Uint8Array;
  /** Every CPI executed below this instruction, in execution order. */
  inner: InnerInstruction[];
}

export interface TokenBalance {
  /** The token account. */
  account: string;
  mint: string;
  /** Token account owner (null if the RPC did not report it). */
  owner: string | null;
  /** Token program (null if not reported). */
  programId: string | null;
  /** Raw amount in base units. */
  amount: bigint;
  decimals: number;
}

export interface LandedTx {
  signature: string;
  slot: bigint;
  /** Unix seconds, or null. */
  blockTime: number | null;
  version: TxVersion;
  /** Account 0: pays the fee and signed. */
  feePayer: string;
  /** Every signature, base58, fee payer's first. */
  signatures: string[];
  /** Static keys, then lookup-table writable, then lookup-table readonly (the order `meta` uses). */
  accountKeys: LandedAccountKey[];
  instructions: LandedInstruction[];
  logs: string[];
  /** `meta.err`: null when the transaction succeeded. */
  err: unknown;
  /** Lamports. */
  fee: bigint;
  unitsConsumed: number | null;
  /** Exact wire length in bytes, signatures included. */
  sizeBytes: number;
  /** v1 only: the message's `transactionConfig`. */
  config: V1Config | null;
  /** Lamport balance of every account key before and after. */
  balances: Record<string, { pre: bigint; post: bigint }>;
  tokenBalances: { pre: TokenBalance[]; post: TokenBalance[] };
}

type Num = number | bigint;
/** The subset of a base64 `getTransaction` result this module reads (Kit returns u64s as bigint). */
export interface RpcTransactionBase64 {
  slot: Num;
  blockTime: Num | null;
  version?: 'legacy' | Num | null;
  transaction: readonly [string, string] | readonly string[];
  meta: {
    err: unknown;
    fee: Num;
    preBalances: readonly Num[];
    postBalances: readonly Num[];
    logMessages?: readonly string[] | null;
    computeUnitsConsumed?: Num | null;
    loadedAddresses?: { writable: readonly string[]; readonly: readonly string[] } | null;
    innerInstructions?:
      | readonly {
          index: Num;
          instructions: readonly { programIdIndex: Num; accounts: readonly Num[]; data: string; stackHeight?: Num | null }[];
        }[]
      | null;
    preTokenBalances?: readonly RpcTokenBalance[] | null;
    postTokenBalances?: readonly RpcTokenBalance[] | null;
  } | null;
}
interface RpcTokenBalance {
  accountIndex: Num;
  mint: string;
  owner?: string | null;
  programId?: string | null;
  uiTokenAmount: { amount: string; decimals: Num };
}

const b58 = getBase58Encoder();
function base58Bytes(s: string): Uint8Array {
  try {
    return new Uint8Array(b58.encode(s));
  } catch {
    return new Uint8Array();
  }
}

/**
 * Normalise a base64-encoded `getTransaction` result. Throws if the RPC returned no `meta` or the wire
 * bytes do not decode (both mean the RPC is not serving what we asked for).
 */
export function landedTransactionFromRpc(res: RpcTransactionBase64): LandedTx {
  if (!res.meta) throw new Error('The RPC returned no transaction status (meta)');
  const meta = res.meta;
  const wire = fromBase64(String(res.transaction[0]));
  const decoded = getTransactionDecoder().decode(wire);
  const compiled = getCompiledTransactionMessageDecoder().decode(decoded.messageBytes);
  const sigs = Object.values(decoded.signatures).map((s) => (s ? getBase58Decoder().decode(s) : ''));

  const staticKeys = compiled.staticAccounts as string[];
  const loadedW = meta.loadedAddresses?.writable ?? [];
  const loadedR = meta.loadedAddresses?.readonly ?? [];
  const h = compiled.header;
  const nStatic = staticKeys.length;
  const accountKeys: LandedAccountKey[] = [
    ...staticKeys.map((address, i) => ({
      address,
      signer: i < h.numSignerAccounts,
      writable:
        i < h.numSignerAccounts
          ? i < h.numSignerAccounts - h.numReadonlySignerAccounts
          : i < nStatic - h.numReadonlyNonSignerAccounts,
    })),
    ...loadedW.map((address) => ({ address, signer: false, writable: true })),
    ...loadedR.map((address) => ({ address, signer: false, writable: false })),
  ];
  const key = (i: Num) => accountKeys[Number(i)]?.address ?? '?';

  let top: { programIndex: number; accounts: number[]; data: Uint8Array }[];
  let config: V1Config | null = null;
  if (compiled.version === 1) {
    top = compiled.instructionHeaders.map((hdr, i) => ({
      programIndex: hdr.programAccountIndex,
      accounts: compiled.instructionPayloads[i]?.instructionAccountIndices ?? [],
      data: Uint8Array.from(compiled.instructionPayloads[i]?.instructionData ?? []),
    }));
    config = decompileTransactionConfig(compiled.configMask, compiled.configValues) as V1Config;
  } else {
    top = compiled.instructions.map((ix) => ({
      programIndex: ix.programAddressIndex,
      accounts: ix.accountIndices ?? [],
      data: Uint8Array.from(ix.data ?? []),
    }));
  }

  const innerByIndex = new Map<number, InnerInstruction[]>();
  for (const group of meta.innerInstructions ?? []) {
    innerByIndex.set(
      Number(group.index),
      group.instructions.map((ix) => ({
        programId: key(ix.programIdIndex),
        accounts: ix.accounts.map(key),
        data: base58Bytes(ix.data),
        stackHeight: ix.stackHeight == null ? 2 : Number(ix.stackHeight),
      })),
    );
  }
  const instructions: LandedInstruction[] = top.map((ix, index) => ({
    index,
    programId: key(ix.programIndex),
    accounts: ix.accounts.map(key),
    data: ix.data,
    inner: innerByIndex.get(index) ?? [],
  }));

  const balances: Record<string, { pre: bigint; post: bigint }> = {};
  accountKeys.forEach((k, i) => {
    balances[k.address] = { pre: BigInt(meta.preBalances[i] ?? 0), post: BigInt(meta.postBalances[i] ?? 0) };
  });
  const tokens = (list: readonly RpcTokenBalance[] | null | undefined): TokenBalance[] =>
    (list ?? []).map((t) => ({
      account: key(t.accountIndex),
      mint: t.mint,
      owner: t.owner ?? null,
      programId: t.programId ?? null,
      amount: BigInt(t.uiTokenAmount.amount),
      decimals: Number(t.uiTokenAmount.decimals),
    }));

  const version: TxVersion = compiled.version === 'legacy' ? 'legacy' : compiled.version === 0 ? 0 : 1;
  return {
    signature: sigs[0] ?? '',
    slot: BigInt(res.slot),
    blockTime: res.blockTime == null ? null : Number(res.blockTime),
    version,
    feePayer: accountKeys[0]?.address ?? '?',
    signatures: sigs,
    accountKeys,
    instructions,
    logs: [...(meta.logMessages ?? [])],
    err: meta.err ?? null,
    fee: BigInt(meta.fee),
    unitsConsumed: meta.computeUnitsConsumed == null ? null : Number(meta.computeUnitsConsumed),
    sizeBytes: wire.length,
    config,
    balances,
    tokenBalances: { pre: tokens(meta.preTokenBalances), post: tokens(meta.postTokenBalances) },
  };
}

/** Lamport change of `address` (post − pre); 0n if it is not in the transaction. */
export function lamportDelta(tx: LandedTx, address: string): bigint {
  const b = tx.balances[address];
  return b ? b.post - b.pre : 0n;
}

/** Sum of token balance changes per mint for token accounts owned by `owner`. */
export function tokenDeltasByOwner(tx: LandedTx, owner: string): Map<string, bigint> {
  const out = new Map<string, bigint>();
  const add = (list: TokenBalance[], sign: bigint) => {
    for (const t of list) if (t.owner === owner) out.set(t.mint, (out.get(t.mint) ?? 0n) + sign * t.amount);
  };
  add(tx.tokenBalances.post, 1n);
  add(tx.tokenBalances.pre, -1n);
  return out;
}
