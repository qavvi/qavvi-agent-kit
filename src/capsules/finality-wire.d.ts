export interface FinalityVote {
  /** Canonical decimal u64. */
  readonly slot: string;
  /** Base58-encoded 32-byte block ID, distinct from a recent blockhash. */
  readonly blockId: string;
  /** Base58 vote account used to resolve the authenticated epoch-E key. */
  readonly voteAccount: string;
  readonly signature: Uint8Array;
}

export interface FinalityChunk extends Omit<FinalityVote, "signature"> {
  readonly version: 2;
  readonly chunkIndex: 0 | 1 | 2;
  readonly shredVersion: number;
  readonly signatureChunk: Uint8Array;
}

export type FinalityChunkResult =
  | { status: "pending"; evicted: boolean }
  | { status: "dropped"; reason: "invalid" | "duplicate" | "conflict" }
  | { status: "complete"; vote: FinalityVote };

export interface FinalityCollector {
  readonly pending: number;
  clear(): void;
  /** Reassembly only. Verify completed votes and deduplicate before counting. */
  push(bytes: Uint8Array): FinalityChunkResult;
}

/** Decode one exact v2 datagram for the local shred version. */
export function decodeFinalityChunk(
  bytes: Uint8Array,
  shredVersion: number,
): FinalityChunk;

/** Bounded FIFO. Accepts 1 to 4096 partial votes, default 4096. */
export function createFinalityCollector(
  shredVersion: number,
  maxPending?: number,
): FinalityCollector;

/** Strict single-block batch. Throws on duplicates, incomplete or malformed input. */
export function assembleFinalityVotes(
  chunks: readonly Uint8Array[],
  shredVersion: number,
): FinalityVote[];

/** Checks one signature only. Supply the trusted key for this account in epoch E.
 * Throws on failure. This does not establish admission, quorum or finality. */
export function verifyFinalityVote(
  vote: FinalityVote,
  publicKey: Uint8Array,
): true;
