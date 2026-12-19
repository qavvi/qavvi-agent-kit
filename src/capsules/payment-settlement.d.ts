import type { PrivateSolanaReview } from "./review.js";
import type { MainnetSettlement } from "./settlement.js";
import type { TransferPolicy } from "./solana.js";

export interface MainnetPaymentOptions {
  /** Untrusted, sensitive disclosure submitted by the payer. */
  readonly review: PrivateSolanaReview<TransferPolicy>;
  /** Exact unsigned v0 message issued and stored by the merchant for this checkout. Never reuse it. */
  readonly expectedMessage: Uint8Array;
  /** Public transaction ID. Verification checks the payer's signature. */
  readonly expectedSignature: string;
  /** Independent single-use 32-byte checkout challenge as 64 lowercase hex characters. */
  readonly expectedChallenge: string;
  /** Exact wallet addresses and positive decimal lamport amounts from the merchant's records. */
  readonly sender: string;
  readonly recipient: string;
  readonly lamports: string;
  readonly maxFeeLamports: string;
}

export type VerifiedMainnetPayment = MainnetSettlement<TransferPolicy>;
export type MainnetPaymentClaim = VerifiedMainnetPayment & {
  readonly challenge: string;
};

/**
 * Read-only verification for one finalized mainnet SOL transfer. Does not
 * consume the order or establish whether this payment has already been used.
 */
export function verifyMainnetPayment(
  options: MainnetPaymentOptions,
): Promise<VerifiedMainnetPayment>;

/**
 * Verify first, then invoke claim once. In a single durable transaction the
 * application must require an open, unexpired checkout, consume its challenge,
 * and reject a signature used for any checkout. Return true only on commit.
 * A thrown error or an ambiguous result is never retried.
 */
export function claimMainnetPayment(
  options: MainnetPaymentOptions & {
    readonly claim: (
      payment: MainnetPaymentClaim,
    ) => boolean | Promise<boolean>;
  },
): Promise<VerifiedMainnetPayment>;
