import type { PrivateSolanaReview } from "./review.js";
import type { MainnetSettlement } from "./settlement.js";
import type { TokenPolicy } from "./token.js";

export interface MainnetUsdcPaymentOptions {
  /** Sensitive disclosure submitted by the payer. Never log this object. */
  readonly review: PrivateSolanaReview<TokenPolicy>;
  /** Exact unsigned v0 TransferChecked message from the merchant's order. */
  readonly expectedMessage: Uint8Array;
  /** Base58 transaction ID. The SDK verifies the payer's Ed25519 signature. */
  readonly expectedSignature: string;
  /** Merchant-issued single-use 32-byte challenge, lowercase hex. */
  readonly expectedChallenge: string;
  /** Ordinary wallet owners. The SDK derives both existing associated token accounts. */
  readonly sender: string;
  readonly recipient: string;
  /** Exact USDC amount in raw base units. "1000000" means 1 USDC. */
  readonly amount: string;
  /** Network fee limit in SOL lamports. Positive decimal u64 string. */
  readonly maxFeeLamports: string;
}

export type VerifiedMainnetUsdcPayment = MainnetSettlement<TokenPolicy> & {
  readonly mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  readonly decimals: 6;
};

export type MainnetUsdcPaymentClaim = VerifiedMainnetUsdcPayment & {
  readonly challenge: string;
};

/** Read-only. Relies on Solana mainnet RPC for finality and balances. Does not consume an order. */
export function verifyMainnetUsdcPayment(
  options: MainnetUsdcPaymentOptions,
): Promise<VerifiedMainnetUsdcPayment>;

/**
 * Verify first and invoke claim once. In one durable transaction the merchant
 * must require an open, unexpired order, matching slot window and consumed
 * signing challenge, reject reused signatures across orders and commit the
 * credit. Return true only on commit. Failed claims are never retried.
 */
export function claimMainnetUsdcPayment(
  options: MainnetUsdcPaymentOptions & {
    readonly claim: (
      payment: MainnetUsdcPaymentClaim,
    ) => boolean | Promise<boolean>;
  },
): Promise<VerifiedMainnetUsdcPayment>;
