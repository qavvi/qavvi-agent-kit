import type { MainnetUsdcPaymentOptions } from "./usdc-settlement.js";
import type { MainnetUsdcPaymentGuard } from "./usdc-guard.js";

export const usdcPaymentRecoveryVersion: "qavvi-encrypted-mainnet-usdc-payment-v1";

export interface UsdcPaymentRecoveryArchive {
  readonly version: typeof usdcPaymentRecoveryVersion;
  readonly salt: string;
  readonly iv: string;
  readonly ciphertext: string;
}

/** Encrypt the verified private review and signature before submission. */
export function createUsdcPaymentRecovery(options: {
  readonly review: MainnetUsdcPaymentOptions["review"];
  readonly signedTransaction: Uint8Array;
  readonly passphrase: string;
}): Promise<UsdcPaymentRecoveryArchive>;

interface UnlockOptions {
  readonly archive: UsdcPaymentRecoveryArchive;
  readonly passphrase: string;
}

/** Sensitive. Both returned fields together reconstruct the signed payment.
 * Requests public hardware verification data only. No Solana RPC or finality check.
 */
export function unlockUsdcPaymentRecovery(options: UnlockOptions): Promise<
  Readonly<{
    review: MainnetUsdcPaymentGuard["review"];
    signature: string;
  }>
>;

/** Supply order terms independently. Mainnet RPC learns the signature and
 * supplies finality and balances. QAVVI_NOT_FINALIZED means the outcome is unknown.
 * Never signs, submits or credits an order.
 */
export function verifyUsdcPaymentRecovery(
  options: UnlockOptions &
    Omit<MainnetUsdcPaymentOptions, "review" | "expectedSignature">,
): Promise<
  Readonly<{
    verified: true;
    scope: "mainnet-usdc-payment";
    kind: "spl-transfer";
    slot: number;
    feeLamports: number;
    hardwareVerified: true;
    authorizesSigning: false;
  }>
>;
