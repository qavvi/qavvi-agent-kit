import type {
  FinalityBlock,
  FinalityBundle,
  FinalityParentLink,
  FinalityTrust,
} from "./finality.js";
import type { ConsensusProof, ConsensusResult } from "./consensus.js";

export type ConsensusBlockMetadata = Readonly<{
  /** Effective parent after replay, including any parent update. */
  parentSlot: string;
  parentBlockId: string;
  /** First data shred of the selected entry batch in the target slot. */
  firstShredIndex: number;
}> &
  (
    | Readonly<{
        descendant: FinalityBlock;
        links: readonly FinalityParentLink[];
      }>
    | Readonly<{ descendant?: never; links?: never }>
  );

export type ConsensusBuildInput = Readonly<{
  trust: FinalityTrust;
  target: FinalityBlock;
  wire: Uint8Array;
  epochs: FinalityBundle["epochs"];
  /** Up to 64 MiB of datagrams framed with encodeFinalityFrame. */
  votes: Uint8Array;
  /** All 1203-byte data shreds of the target slot, in order from index zero. */
  dataShreds: readonly Uint8Array[];
  block: ConsensusBlockMetadata;
}>;

/** Assemble and independently verify a portable consensus inclusion proof offline.
 * The caller must authenticate the trust pins, target and signed bytes separately. */
export function buildConsensusProof(input: ConsensusBuildInput): Promise<{
  proof: ConsensusProof;
  result: ConsensusResult;
}>;
