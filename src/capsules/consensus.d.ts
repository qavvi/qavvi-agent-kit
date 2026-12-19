import type {
  FinalityBlock,
  FinalityTrust,
  FinalityBundle,
  FinalityInclusionProof,
  FinalityParentLink,
  FinalizedTransaction,
} from "./finality.js";
export const consensusExampleGenesis: string;
export type ConsensusProof = Readonly<{
  bundle: FinalityBundle;
  inclusion: FinalityInclusionProof;
}> &
  (
    | Readonly<{
        descendant: FinalityBlock;
        links: readonly FinalityParentLink[];
      }>
    | Readonly<{ descendant?: never; links?: never }>
  );
export type ConsensusResult = FinalizedTransaction &
  Readonly<{
    transactionId: string;
    feePayerScheme: "ML-DSA-44" | "Ed25519";
    mlDsa44: number;
    ed25519: number;
    signaturesVerified: true;
    activationEpoch: string;
    activationSlot: string;
    epochsCovered: string;
    consensusVerifiedUnderPins: true;
    rpcUsed: false;
    trustSourceVerified: false;
    network: "synthetic-example" | "caller-supplied";
  }>;
/** Authenticates signature, consensus and inclusion relative to your separately trusted inputs. Never authorizes payment or verifies a live activation. */
export function verifyConsensusTransaction(
  input: Readonly<{
    trust: FinalityTrust;
    target: FinalityBlock;
    wire: Uint8Array;
    proof: ConsensusProof;
  }>,
): Promise<ConsensusResult>;
