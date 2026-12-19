import type { FinalityBlock } from "./finality.js";

/** Qavvi envelope carrying Agave chained data shreds and the ordered FEC roots. */
export type FinalityInclusionProof = Readonly<{
  parentSlot: string;
  parentBlockId: string;
  /** All 32-byte roots in block order, encoded as base58. */
  fecRoots: readonly string[];
  /** One complete entry batch, in order, using canonical base64. */
  dataShreds: readonly string[];
  /** Authenticated preceding batch delimiter. Null only when starting at index zero. */
  previousShred: string | null;
}>;

export type FinalityInclusionResult = FinalityBlock &
  Readonly<{
    shredVersion: number;
    /** Absolute data shred index of the start of this batch. */
    firstShredIndex: number;
    /** Zero-based index within the batch. */
    entryIndex: number;
    /** Zero-based index within the entry. */
    transactionIndex: number;
    /** Lowercase SHA-256 hex of the exact serialized transaction. */
    transactionDigest: string;
    transactionInclusionVerified: true;
    executionVerified: false;
  }>;

/** Verify physical inclusion in an independently authenticated block.
 * Does not establish consensus, signer authorization, execution or settlement. */
export function verifyTransactionInclusion(
  proof: FinalityInclusionProof,
  target: FinalityBlock & Readonly<{ shredVersion: number }>,
  transaction: Uint8Array,
): FinalityInclusionResult;
