import type {
  MainnetUsdcPaymentGuard,
  ReviewMainnetUsdcPaymentOptions,
} from "./usdc-guard.js";
import type {
  MainnetPaymentGuard,
  ReviewMainnetPaymentOptions,
} from "./payment-guard.js";

/** Node only. Authenticate a review to a project. Never pass a key to a browser. */
export function reviewProjectPayment(
  options: ReviewMainnetPaymentOptions,
  apiKey: string,
): Promise<MainnetPaymentGuard>;

/** Node only. The API key is sent only to Qavvi's two pinned review endpoints. */
export function reviewProjectUsdcPayment(
  options: ReviewMainnetUsdcPaymentOptions,
  apiKey: string,
): Promise<MainnetUsdcPaymentGuard>;
