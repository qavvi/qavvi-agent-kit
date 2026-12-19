import type { FinalityVote } from "./finality-wire.js";
import type { FinalityEpoch } from "./finality-stake.js";
export * from "./finality-wire.js";
export {
  deriveFinalityRegistration,
  parseFinalityRegistration,
  decodeFinalityRegistrationInstruction,
  finalityEpochDigest,
  type FinalityEpoch,
  type FinalityValidator,
  type FinalityRegistration,
} from "./finality-stake.js";

export const SIMD_0772: Readonly<{
  proposal: "SIMD-0772";
  revision: "2d40958ce17c733d52a230d374ba1961734c3844";
  draft: true;
  scheme: "ML-DSA-44";
  context: "ALPENGLOW_PQF";
}>;

export type FinalityTrust = Readonly<{
  genesisHash: string;
  shredVersion: number;
  activationEpoch: string;
  activationSlot: string;
  /** From independently authenticated replay, in order starting at activation. */
  epochDigests: readonly string[];
}>;
export type FinalityBlock = Readonly<{ slot: string; blockId: string }>;
export type FinalityTally = Readonly<{
  signed: string;
  total: string;
  met: boolean;
}>;
export type FinalityProof = FinalityBlock &
  Readonly<{
    epoch: string;
    countedAccounts: number;
    current: FinalityTally;
    next: FinalityTally;
    /** Sufficient stake for this block only. Call verifyBlock for epoch continuity. */
    directProofVerified: boolean;
  }>;
export type FinalityResult = FinalityBlock &
  Readonly<{
    genesisHash: string;
    revision: typeof SIMD_0772.revision;
    draft: true;
    scope: "block-only";
    kind: "direct" | "ancestor";
    certificate: FinalityProof;
    parentLinks: number;
    transactionInclusionVerified: false;
  }>;
export type FinalityDatagrams = FinalityBlock &
  Readonly<{ epoch: string; chunks: readonly string[] }>;
export interface FinalityWatcher {
  push(
    bytes: Uint8Array,
  ): "dropped" | "pending" | "counted" | "quorum" | "closed";
  progress(): FinalityProof;
  exportProof(): FinalityDatagrams;
}
export interface FinalityVerifier {
  watchBlock(input: FinalityBlock & { epoch: string }): FinalityWatcher;
  /** Append only the next independently authenticated digest. Never read this from vote evidence. */
  pinNextEpoch(epoch: string, digest: string): void;
  addEpoch(record: FinalityEpoch): void;
  releaseEpoch(epoch: string): void;
  status(): Readonly<{
    lastVerified: FinalityProof | null;
    missingEpoch: string | null;
  }>;
  submitVotes(
    input: FinalityBlock & { epoch: string; votes: readonly FinalityVote[] },
  ): FinalityProof;
  submitChunks(
    input: FinalityBlock & { epoch: string; chunks: readonly Uint8Array[] },
  ): FinalityProof;
  verifyBlock(target: FinalityBlock): FinalityResult;
  verifyAncestor(
    target: FinalityBlock,
    descendant: FinalityBlock,
    authenticatedParent: (
      child: FinalityBlock,
    ) => FinalityBlock | Promise<FinalityBlock>,
  ): Promise<FinalityResult>;
}
export function createFinalityVerifier(trust: FinalityTrust): FinalityVerifier;

export type FinalityBundle = Readonly<{
  revision: string;
  epochs: readonly (Omit<FinalityEpoch, "validators"> & {
    validators: readonly (Omit<
      import("./finality-stake.js").FinalityValidator,
      "publicKey"
    > & {
      publicKey: string;
    })[];
  })[];
  proofs: readonly FinalityDatagrams[];
}>;
/** Validates untrusted JSON evidence against an independent trust root and exact target. */
export function verifyFinalityBundle(
  bundle: FinalityBundle,
  trust: FinalityTrust,
  target: FinalityBlock,
): FinalityResult;

export type FinalityTraceEntry = Readonly<{
  epoch: string;
  slot: string;
  current: FinalityTally;
  next: FinalityTally;
  missingEpoch: string | null;
  lastVerifiedSlot: string | null;
}>;
/** Same checks, with per-proof tallies and reporting progress in arrival order. */
export function replayFinalityBundle(
  bundle: FinalityBundle,
  trust: FinalityTrust,
  target: FinalityBlock,
): Readonly<{ result: FinalityResult; trace: readonly FinalityTraceEntry[] }>;
