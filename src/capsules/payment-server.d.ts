import type {
  MainnetPaymentGuard,
  ReviewMainnetPaymentOptions,
} from "./payment-guard.js";

/** Node only. Authenticate a review to a project. Never pass a key to a browser. */
export function reviewProjectPayment(
  options: ReviewMainnetPaymentOptions,
  apiKey: string,
): Promise<MainnetPaymentGuard>;
