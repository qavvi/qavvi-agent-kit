import type {
  HardwareVerifier,
  InspectSolanaTransactionOptions,
  ReviewedTransaction,
  SolanaCapsule,
  TransactionPolicy,
  VerifiedCapsule,
} from "./solana.js";
import type { SolanaMessageComparison } from "./compare.js";
export type {
  SolanaMessageChange,
  SolanaMessageComparison,
} from "./compare.js";

/** Sensitive. This object contains the full cleartext message, policy and opening. */
export interface PrivateSolanaReview<
  P extends TransactionPolicy = TransactionPolicy,
> {
  readonly version: "qavvi-private-solana-review-v1";
  readonly capsule: SolanaCapsule;
  readonly policy: P;
  readonly message: string;
  readonly opening: string;
  readonly challenge: string;
}
export function createSolanaReview<P extends TransactionPolicy>(
  options: InspectSolanaTransactionOptions<P>,
): Promise<PrivateSolanaReview<P>>;

export interface VerifiedSolanaReview<
  P extends TransactionPolicy = TransactionPolicy,
> extends SolanaMessageComparison {
  /** Authenticated historical evidence. Check matches for the candidate. */
  readonly verified: VerifiedCapsule;
  readonly policy: P;
  readonly transfer: ReviewedTransaction<P>;
  readonly authorizesSigning: false;
}
/** Compares exact message bytes. Does not consult RPC or authorize a payment. */
export function verifySolanaReview<P extends TransactionPolicy>(options: {
  readonly review: PrivateSolanaReview<P>;
  readonly candidate: Uint8Array;
  readonly format?: "message" | "transaction";
  readonly workerPin: string;
  readonly verifyHardware?: HardwareVerifier;
}): Promise<VerifiedSolanaReview<P>>;
