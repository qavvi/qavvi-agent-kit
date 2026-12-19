import type {
  FinalityBlock,
  FinalityTrust,
  FinalityBundle,
  FinalityResult,
} from "./finality.js";
import type { FinalityParentLink } from "./finality-ancestry.js";
import type { FinalityClientOptions } from "./finality-client.js";
import type { FinalityInclusionProof } from "./finality-inclusion.js";
import type {
  FinalityIntent,
  FinalityExecution,
  FinalityTransfer,
} from "./finality-settlement.js";
export type {
  FinalityIntent,
  FinalityExecution,
  FinalityTransfer,
} from "./finality-settlement.js";

export type FinalityLocator = Pick<
  FinalityExecution,
  | "genesisHash"
  | "slot"
  | "blockId"
  | "firstShredIndex"
  | "entryIndex"
  | "transactionIndex"
>;
export type FinalityReplay = (
  location: FinalityLocator,
) => FinalityExecution | Promise<FinalityExecution>;
export type FinalityTransactionOptions = Readonly<{
  trust: FinalityTrust;
  target: FinalityBlock;
  /** Exact signed transaction bytes from a source independent of the proof. */
  wire: Uint8Array;
  inclusion: FinalityInclusionProof;
}> &
  (
    | Readonly<{
        bundle: FinalityBundle;
        service?: never;
        descendant?: never;
        links?: never;
      }>
    | Readonly<{
        bundle: FinalityBundle;
        service?: never;
        descendant: FinalityBlock;
        links: readonly FinalityParentLink[];
      }>
    | Readonly<{
        bundle?: never;
        links?: never;
        descendant?: never;
        service: Omit<FinalityClientOptions, "trust" | "target">;
      }>
  );
export type FinalizedTransaction = Omit<
  FinalityResult,
  "scope" | "transactionInclusionVerified"
> &
  Readonly<{
    scope: "transaction-inclusion";
    location: FinalityLocator;
    transactionDigest: string;
    networkActivationVerified: false;
    transactionInclusionVerified: true;
    executionCommittedByBlock: false;
    executionVerified: false;
    settlementVerified: false;
  }>;
export type FinalizedTransfer = Omit<
  FinalizedTransaction,
  "scope" | "executionVerified" | "settlementVerified"
> &
  Readonly<{
    scope: "sol-transfer";
    executionVerified: true;
    settlementVerified: true;
    executionSource: "pinned-replay-receipt" | "trusted-local-replay";
    replayKeySha256: string | null;
    transfer: FinalityTransfer;
  }>;
export type FinalityReceipt = Readonly<{
  format: "qavvi.sol-replay.v1";
  execution: Omit<FinalityExecution, "wire"> & Readonly<{ wire: string }>;
  signature: string;
}>;
export type FinalityTransferOptions = FinalityTransactionOptions &
  Readonly<{ intent: FinalityIntent }> &
  (
    | Readonly<{
        replay: FinalityReplay;
        receipt?: never;
        replayPublicKey?: never;
      }>
    | Readonly<{
        replay?: never;
        receipt: FinalityReceipt;
        replayPublicKey: Uint8Array;
      }>
  );
export type SettlementExpectations = Readonly<{
  target: FinalityBlock;
  wire: string;
  intent: FinalityIntent;
  replayPublicKey: string;
}>;
export type SettlementProof = Readonly<{
  bundle: FinalityBundle;
  inclusion: FinalityInclusionProof;
  receipt: FinalityReceipt;
}> &
  (
    | Readonly<{ descendant?: never; links?: never }>
    | Readonly<{
        descendant: FinalityBlock;
        links: readonly FinalityParentLink[];
      }>
  );
/** Block bytes only. A failed or discarded transaction can still be present. */
export function verifyFinalizedTransaction(
  options: FinalityTransactionOptions,
): Promise<FinalizedTransaction>;
/** Requires a trusted local replay or a separately pinned replay operator. Never credits funds. */
export function verifyFinalizedTransfer(
  options: FinalityTransferOptions,
): Promise<FinalizedTransfer>;
/** Operate on trusted local replay only. The signer must use the supplied ML-DSA-44 context. */
export function issueFinalityReceipt(
  options: FinalityTransactionOptions &
    Readonly<{
      intent: FinalityIntent;
      replay: FinalityReplay;
      replayPublicKey: Uint8Array;
      sign: (
        payload: Uint8Array,
        context: Uint8Array,
      ) => Uint8Array | Promise<Uint8Array>;
    }>,
): Promise<FinalityReceipt>;
/** Offline JSON mode. Obtain both trust and expected independently from proof. */
export function verifySettlementArchive(
  options: Readonly<{
    trust: FinalityTrust;
    expected: SettlementExpectations;
    proof: SettlementProof;
  }>,
): Promise<FinalizedTransfer>;
