import type {
  FinalityBlock,
  FinalityBundle,
  FinalityResult,
  FinalityTrust,
} from "./finality.js";

export type FinalityParentCommitment = Readonly<{
  parentSlot: string;
  parentBlockId: string;
  /** 1 to 1024 child FEC set roots in block order, each 32 bytes encoded as base58. */
  fecRoots: readonly string[];
}>;

/** slot and blockId identify the child whose root commits to the parent. */
export type FinalityParentLink = FinalityBlock & FinalityParentCommitment;

/** Recompute the child's block ID for assembly. The root alone cannot
 * authenticate the child slot, parentage or finality. */
export function deriveParentCommitment(input: FinalityParentCommitment): string;

/** Check the direct descendant and every link through the exact target.
 * The target must be at or after the trusted voting activation slot.
 * Supply independently trusted pins and target. No validator replay,
 * transaction inclusion, network activation or execution check. */
export function verifyFinalityAncestry(
  input: Readonly<{
    trust: FinalityTrust;
    target: FinalityBlock;
    descendant: FinalityBlock;
    bundle: FinalityBundle;
    /** Descendant first. Up to 65536 links and 262144 FEC roots in total. */
    links: readonly FinalityParentLink[];
  }>,
): Promise<FinalityResult>;
