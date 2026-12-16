import type { HardwareVerifier } from "./solana.js";
import type { PrivateSolanaReview } from "./review.js";
export const encryptedReviewVersion: "qavvi-encrypted-solana-review-v1";
export interface EncryptedSolanaReview {
  readonly version: typeof encryptedReviewVersion;
  readonly salt: string;
  readonly iv: string;
  readonly ciphertext: string;
}
interface Credentials {
  readonly workerPin: string;
  readonly verifyHardware?: HardwareVerifier;
  readonly passphrase: string;
}
/** Authenticates and encrypts a historical review. Never grants approval. */
export function encryptSolanaReview(
  options: Credentials & {
    readonly review: PrivateSolanaReview;
  },
): Promise<EncryptedSolanaReview>;
/** Returns sensitive plaintext only after worker verification. Compare the candidate separately. */
export function decryptSolanaReview(
  options: Credentials & {
    readonly archive: EncryptedSolanaReview;
  },
): Promise<PrivateSolanaReview>;
