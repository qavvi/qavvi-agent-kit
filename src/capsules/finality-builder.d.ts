import type { FinalityBlock } from "./finality.js";
import type { FinalityInclusionProof } from "./finality-inclusion.js";

/** Build one batch proof from all data shreds in the slot, starting at index 0.
 * Supply the effective parent and batch start from replay, and pin the target independently. */
export function createTransactionInclusion(
  input: Readonly<{
    target: FinalityBlock & Readonly<{ shredVersion: number }>;
    parentSlot: string;
    parentBlockId: string;
    dataShreds: readonly Uint8Array[];
    firstShredIndex: number;
    wire: Uint8Array;
  }>,
): FinalityInclusionProof;
