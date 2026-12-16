import type {
  CheckBeforeSigningOptions,
  TransactionPolicy,
  TransferReview,
} from "./solana.js";

type Awaitable<T> = T | PromiseLike<T>;

export interface WalletPreflightDisclosure {
  /** Positive decimal string. Independent of the transfer or swap cap. */
  readonly maxFeeLamports: string;
  /** True shares the unsigned transaction in addition to its message. */
  readonly simulate: boolean;
}

export interface WalletPreflight<
  P extends TransactionPolicy = TransactionPolicy,
> {
  readonly maxFeeLamports: string;
  /** Defaults to false. If enabled, simulation must succeed twice. */
  readonly simulate?: boolean;
  /** Trusted wallet callback. Return only the parsed JSON-RPC result. */
  readonly rpc: (
    method:
      | "getGenesisHash"
      | "isBlockhashValid"
      | "getFeeForMessage"
      | "simulateTransaction",
    params: unknown[],
  ) => Awaitable<unknown>;
  /** Explicitly approve sharing pre-signing details with this RPC for both checks. */
  readonly allowDisclosure: (
    review: TransferReview<P>,
    details: WalletPreflightDisclosure,
  ) => Awaitable<boolean>;
}

export interface WalletPreflightResult {
  readonly feeLamports: string;
  readonly maxFeeLamports: string;
  readonly simulated: boolean;
  /** Confirmed RPC context slot of the last pre-approval check. */
  readonly slot: number;
}

export interface WalletReview<P extends TransactionPolicy = TransactionPolicy>
  extends TransferReview<P> {
  /** Present only if the wallet enabled the optional RPC checks. */
  readonly preflight?: WalletPreflightResult;
}

/** Structural subset of @wallet-standard/base WalletAccount. */
export interface WalletStandardAccount {
  readonly address: string;
  readonly publicKey: Omit<
    Uint8Array,
    "copyWithin" | "fill" | "reverse" | "set" | "sort"
  >;
  readonly chains: readonly string[];
  readonly features: readonly string[];
}

/** Accepts a Wallet without requiring a compile-time feature assertion. */
export interface WalletStandardWallet {
  readonly version: "1.0.0";
  readonly accounts: readonly WalletStandardAccount[];
  readonly chains: readonly string[];
  readonly features: Readonly<Record<`${string}:${string}`, unknown>>;
}

export interface SignWithWalletOptions<
  P extends TransactionPolicy = TransactionPolicy,
> extends CheckBeforeSigningOptions<P> {
  readonly wallet: WalletStandardWallet;
  /** The exact authorized object selected from wallet.accounts. */
  readonly account: WalletStandardAccount;
  /** Omit to keep the transaction bytes out of RPC checks. */
  readonly preflight?: WalletPreflight<P>;
  readonly confirm: (review: WalletReview<P>) => Awaitable<boolean>;
}

/** Request one signature and verify the returned bytes. Never connects or broadcasts. */
export function signWithWallet<P extends TransactionPolicy>(
  options: SignWithWalletOptions<P>,
): Promise<Uint8Array>;
