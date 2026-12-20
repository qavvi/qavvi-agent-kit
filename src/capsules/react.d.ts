import type {
  MainnetPaymentGuard,
  ReviewMainnetPaymentOptions,
} from "./payment-guard.js";

export type PaymentReview = {
  /** Starts a new review. Read status after React renders the result. */
  readonly review: (options: ReviewMainnetPaymentOptions) => Promise<void>;
  /** Discards the guard and ignores pending results. Cannot revoke a wallet prompt. */
  readonly reset: () => void;
} & (
  | { readonly status: "ready"; readonly guard: MainnetPaymentGuard }
  | {
      readonly status: "idle" | "reviewing" | "expired" | "used" | "error";
      readonly guard?: undefined;
    }
);

/** Review a v0 SOL payment. Use a fresh component key for every checkout. */
export function usePaymentReview(): PaymentReview;
