import type { PrivateSolanaReview } from "./review.js";
import type { TransferPolicy } from "./solana.js";

export const paymentRecoveryVersion: "qavvi-encrypted-mainnet-payment-v1";

export interface PaymentRecoveryArchive {
  readonly version: typeof paymentRecoveryVersion;
  readonly salt: string;
  readonly iv: string;
  readonly ciphertext: string;
}

/** Store privately. Includes both the review and the wallet signature. */
export function createPaymentRecovery(options: {
  readonly review: PrivateSolanaReview<TransferPolicy>;
  readonly signedTransaction: Uint8Array;
  readonly passphrase: string;
}): Promise<PaymentRecoveryArchive>;

/** Read only. Mainnet RPC learns the public signature and supplies finality.
 * No order credit or new signing authority. QAVVI_NOT_FINALIZED indicates
 * an unknown outcome. Do not sign or send a replacement automatically.
 */
export function verifyPaymentRecovery(options: {
  readonly archive: PaymentRecoveryArchive;
  readonly passphrase: string;
}): Promise<
  Readonly<{
    verified: true;
    scope: "mainnet-payment";
    kind: "sol-transfer";
    slot: number;
    feeLamports: 5000;
    hardwareVerified: true;
    authorizesSigning: false;
  }>
>;

/** Sensitive. Opens and authenticates an archive without querying Solana.
 * Requests public hardware verification data only. The private review and
 * signature can reconstruct the original signed transaction. Keep both local.
 * No finality or balance check. Never grants signing authority.
 */
export function unlockPaymentRecovery(options: {
  readonly archive: PaymentRecoveryArchive;
  readonly passphrase: string;
}): Promise<Readonly<{
  review: PrivateSolanaReview<TransferPolicy>;
  signature: string;
}>>;
