import type { PrivateSolanaReview } from "./review.js";
import type { TokenPolicy, TokenTransfer } from "./token.js";
import type {
  SignWithWalletOptions,
  WalletPreflight,
  WalletPreflightResult,
  WalletReview,
} from "./wallet.js";

export interface ReviewMainnetUsdcPaymentOptions {
  /** Canonical unsigned v0 message with exactly one classic SPL TransferChecked. */
  readonly message: Uint8Array;
  /** Independently expected wallet owners. Both token accounts must exist. */
  readonly sender: string;
  readonly recipient: string;
  /** Exact positive decimal u64 in raw units. "1000000" means 1 USDC. */
  readonly amount: string;
  /** Register 32 fresh random bytes as lowercase hex for this order. */
  readonly challenge: string;
}

type Usdc = {
  readonly mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  readonly decimals: 6;
};
type Policy = TokenPolicy & Usdc;
type Transfer = TokenTransfer & Usdc & { readonly format: "v0" };
type WalletOptions = SignWithWalletOptions<Policy>;

export interface SignMainnetUsdcPaymentOptions
  extends Pick<WalletOptions, "wallet" | "account" | "connection"> {
  /** Approve RPC disclosure for account checks, fee quotes and simulation. */
  readonly preflight: Omit<WalletPreflight<Policy>, "simulate"> & {
    /** Required. Omission also enables simulation. */
    readonly simulate?: true;
  };
  /** Show the wallet owners, token amount and SOL fee before signing. */
  readonly confirm: (
    review: WalletReview<Policy> & {
      readonly transfer: Transfer;
      readonly preflight: WalletPreflightResult & { readonly simulated: true };
    },
  ) => boolean | PromiseLike<boolean>;
  /** Atomically consume this order's challenge once across all sessions. */
  readonly consume: WalletOptions["consume"];
}

export interface MainnetUsdcPaymentGuard {
  /** Sensitive. Contains the cleartext message, policy and private opening. */
  readonly review: PrivateSolanaReview<Policy>;
  readonly transfer: Transfer;
  readonly workerPin: string;
  /** Unix milliseconds. The blockhash may expire sooner. */
  readonly expiresAt: number;
  /** One attempt, including rejection. Returns signed bytes without submitting. */
  readonly sign: (
    options: SignMainnetUsdcPaymentOptions,
  ) => Promise<Uint8Array>;
}

/** Request a pinned hardware review for one exact mainnet USDC payment. */
export function reviewMainnetUsdcPayment(
  options: ReviewMainnetUsdcPaymentOptions,
): Promise<MainnetUsdcPaymentGuard>;
