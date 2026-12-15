import type { CheckBeforeSigningOptions, TransactionPolicy } from "./solana.js";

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
}

/** Request one signature and verify the returned bytes. Never connects or broadcasts. */
export function signWithWallet<P extends TransactionPolicy>(
  options: SignWithWalletOptions<P>,
): Promise<Uint8Array>;
