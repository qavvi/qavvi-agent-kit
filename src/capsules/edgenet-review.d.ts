import type {
  HardwareVerifier,
  SolanaCapsule,
  SolanaTransport,
  TransferPolicy,
} from "./solana.js";
import type { CapsuleStore } from "./store.js";

export interface EdgenetTransferInput {
  /** Exact, unsigned 164-byte v2 System transfer. */
  readonly message: Uint8Array;
  /** Choose the limits independently of the candidate transaction. */
  readonly policy: TransferPolicy;
}

/** Sensitive. Keep this with the privately held policy and message. */
export interface PrivateEdgenetReview {
  readonly version: "qavvi.edgenet.v2.system-transfer.review.v1";
  readonly nonce: string;
  readonly capsule: SolanaCapsule;
  readonly opening: string;
}

/** Public receipt identifier. Proving its binding requires the private review. */
export interface EdgenetReviewEvidence {
  readonly workerPin: string;
  readonly receiptSha256: string;
  /** Unix milliseconds. Historical verification does not extend expiry. */
  readonly expiresAt: number;
  readonly hardwareVerified: true;
  /** The worker interprets the projected transfer. The caller checks native framing. */
  readonly scope: "system-transfer-v0-projection";
}

export interface EdgenetReviewResult {
  readonly review: PrivateEdgenetReview;
  readonly evidence: EdgenetReviewEvidence;
}

type Awaitable<T> = T | PromiseLike<T>;
interface EdgenetReviewSource {
  readonly workerPin: string;
  readonly verifyHardware: HardwareVerifier;
}
interface EdgenetReviewNetwork {
  getGenesisHash(): Awaitable<string>;
  isBlockhashValid(
    blockhash: string,
    options: { commitment: "confirmed"; minContextSlot: number },
  ): Awaitable<{ value: boolean; context: { slot: number } }>;
}
type StoredInput = EdgenetTransferInput & {
  readonly store: Pick<CapsuleStore, "issue" | "consume">;
};
type VerifyInput = EdgenetTransferInput & {
  readonly review: PrivateEdgenetReview;
};

/** Checks Edgenet, the pinned Qavvi TDX worker and one-use challenge. Never signs. */
export function reviewWithQavvi(
  input: StoredInput,
): Promise<EdgenetReviewResult>;
/** Historical only. Rechecks the attestation, worker signature and binding. */
export function verifyWithQavvi(
  input: VerifyInput,
): Promise<EdgenetReviewEvidence>;
/** Use only with an independently trusted hardware verifier, worker pin and RPC. */
export function reviewEdgenetTransfer(
  input: StoredInput &
    EdgenetReviewSource & {
      readonly transport: SolanaTransport;
      readonly connection: EdgenetReviewNetwork;
    },
): Promise<EdgenetReviewResult>;
export function verifyEdgenetTransfer(
  input: VerifyInput & EdgenetReviewSource,
): Promise<EdgenetReviewEvidence>;
