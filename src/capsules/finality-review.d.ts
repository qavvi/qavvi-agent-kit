import type { PrivateNativeEdgenetReview } from "./edgenet-native.js";
import type {
  FinalityTransferOptions,
  FinalizedTransfer,
} from "./finality-transaction.js";
import type { PrivateSolanaReview } from "./review.js";
import type { HardwareVerifier, TransferPolicy } from "./solana.js";

export type ReviewedFinalizedTransfer = FinalizedTransfer &
  Readonly<{
    reviewVerified: true;
    /** Refers only to the Capsule worker that reviewed the transfer. */
    hardwareVerified: boolean;
    /** Historical review expiry in Unix milliseconds. */
    reviewExpiresAt: number;
    authorizesSigning: false;
  }>;

export type ReviewedFinalizedTransferOptions = Readonly<{
  payment: FinalityTransferOptions;
  /** Separately retained wallet challenge, or wallet nonce on Edgenet v2. */
  expectedChallenge: string;
  /** Independently trusted review worker fingerprint. */
  workerPin: string;
}> &
  (
    | Readonly<{
        review: PrivateSolanaReview<TransferPolicy>;
        /** Supply to require hardware evidence. A software review cannot satisfy this check. */
        verifyHardware?: HardwareVerifier;
      }>
    | Readonly<{
        /** Only native Edgenet v2 reviews with maxLamports equal to the exact payment amount. */
        review: PrivateNativeEdgenetReview;
        verifyHardware: HardwareVerifier;
      }>
  );

/** Historical comparison only. Never signs, sends or credits. Keep the disclosure private.
 * A configured proof service, replay adapter or hardware verifier may use the network. */
export function verifyReviewedFinalizedTransfer(
  options: ReviewedFinalizedTransferOptions,
): Promise<ReviewedFinalizedTransfer>;
