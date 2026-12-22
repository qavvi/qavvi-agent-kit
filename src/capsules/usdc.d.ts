export { reviewMainnetUsdcPayment } from "./usdc-guard.js";
export type {
  MainnetUsdcPaymentGuard,
  ReviewMainnetUsdcPaymentOptions,
  SignMainnetUsdcPaymentOptions,
} from "./usdc-guard.js";
export {
  verifyMainnetUsdcPayment,
  claimMainnetUsdcPayment,
} from "./usdc-settlement.js";
export type {
  MainnetUsdcPaymentOptions,
  VerifiedMainnetUsdcPayment,
  MainnetUsdcPaymentClaim,
} from "./usdc-settlement.js";
export declare const usdcMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export interface CreateMainnetUsdcPaymentOptions {
  /** Payer wallet owner, also the fee payer. */
  readonly sender: string;
  /** Recipient wallet owner. Both associated token accounts must exist. */
  readonly recipient: string;
  /** Positive integer raw units. Pass parseUsdcAmount("1.50") for 1.5 USDC. */
  readonly amount: string;
  readonly recentBlockhash: string;
}
/** Build one unsigned mainnet USDC v0 TransferChecked. Does not query or submit. */
export declare function createMainnetUsdcPayment(
  options: CreateMainnetUsdcPaymentOptions,
): Uint8Array;
/** Convert an exact positive display amount to raw units. No rounding. */
export declare function parseUsdcAmount(value: string): string;
/** Format a positive raw u64 as a minimal six-place or shorter decimal. */
export declare function formatUsdcAmount(amount: string): string;

export {
  createUsdcPaymentRecovery,
  unlockUsdcPaymentRecovery,
  verifyUsdcPaymentRecovery,
  usdcPaymentRecoveryVersion,
} from "./usdc-recovery.js";
export type { UsdcPaymentRecoveryArchive } from "./usdc-recovery.js";
