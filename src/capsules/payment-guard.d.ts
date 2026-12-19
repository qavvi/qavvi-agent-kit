import type { PrivateSolanaReview } from "./review.js";
import type { SolanaTransfer, TransferPolicy } from "./solana.js";
import type {
  SignWithWalletOptions,
  WalletPreflight,
  WalletPreflightResult,
  WalletReview,
} from "./wallet.js";

export interface ReviewMainnetPaymentOptions {
  /** Serialized v0 message for one System Program transfer, without signatures. */
  readonly message: Uint8Array;
  /** Independently expected wallet addresses and exact positive decimal u64. */
  readonly sender: string;
  readonly recipient: string;
  readonly lamports: string;
  /** Generate 32 random bytes per review and register their lowercase hex locally. */
  readonly challenge: string;
}

type WalletOptions = SignWithWalletOptions<TransferPolicy>;

export interface SignMainnetPaymentOptions extends Pick<
  WalletOptions,
  "wallet" | "account" | "connection"
> {
  /** The trusted RPC receives unsigned bytes only after disclosure approval. */
  readonly preflight: Omit<WalletPreflight<TransferPolicy>, "simulate"> & {
    /** Always enabled for mainnet payments. */
    readonly simulate?: true;
  };
  /** Show the exact payment and quoted fee before asking for a signature. */
  readonly confirm: (
    review: WalletReview<TransferPolicy> & {
      readonly preflight: WalletPreflightResult & { readonly simulated: true };
    },
  ) => boolean | PromiseLike<boolean>;
  /** Atomically consume only a fresh, locally issued challenge across sessions. */
  readonly consume: WalletOptions["consume"];
}

export interface MainnetPaymentGuard {
  /** Sensitive. Includes the cleartext message and private opening. */
  readonly review: PrivateSolanaReview<TransferPolicy>;
  readonly transfer: SolanaTransfer & { readonly format: "v0" };
  readonly workerPin: string;
  /** Unix milliseconds. The blockhash may expire sooner. */
  readonly expiresAt: number;
  /** One attempt, including rejection. Returns a verified signed wire without submitting it. */
  readonly sign: (options: SignMainnetPaymentOptions) => Promise<Uint8Array>;
}

/** Verify an exact mainnet SOL payment with the pinned TDX worker. */
export function reviewMainnetPayment(
  options: ReviewMainnetPaymentOptions,
): Promise<MainnetPaymentGuard>;
