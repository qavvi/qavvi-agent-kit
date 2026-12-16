import type { SolanaSwap, SwapPolicy } from "./swap.js";
import type { TokenConnection } from "./token.js";

type Awaitable<T> = T | PromiseLike<T>;

export interface DevnetQuoteConnection extends TokenConnection {
  getGenesisHash(): Awaitable<string>;
  getLatestBlockhashAndContext(config: {
    commitment: "confirmed";
    minContextSlot: number;
  }): Awaitable<{
    readonly context: { readonly slot: number };
    readonly value: {
      readonly blockhash: string;
      readonly lastValidBlockHeight: number;
    };
  }>;
  isBlockhashValid(
    blockhash: string,
    config: { commitment: "confirmed"; minContextSlot: number },
  ): Awaitable<{
    readonly context: { readonly slot: number };
    readonly value: boolean;
  }>;
}

export interface DevnetQuoteOptions
  extends Omit<
    SwapPolicy,
    "genesisHash" | "kind" | "maxAmountIn" | "minAmountOut"
  > {
  readonly connection: DevnetQuoteConnection;
  /** Positive u64 decimal string in input mint base units. */
  readonly amountIn: string;
  /** Integer from 0 to 500. The output floor rounds up. */
  readonly slippageBps: number;
  /** Independently pinned pool trade fee per million, defaults to 2500. */
  readonly expectedFeeRatePpm?: number;
}

export interface DevnetSwapQuote {
  readonly policy: SwapPolicy;
  readonly message: Uint8Array;
  readonly swap: SolanaSwap;
  readonly slot: number;
  readonly blockSlot: number;
  readonly amountIn: string;
  readonly expectedAmountOut: string;
  readonly minimumAmountOut: string;
  /** Pool fee in raw input mint units. Network fees are separate. */
  readonly feeAmount: string;
  readonly feeRatePpm: number;
  readonly slippageBps: number;
  readonly lastValidBlockHeight: number;
  /** Local freshness limit in Unix milliseconds. The blockhash may expire sooner. */
  readonly expiresAt: number;
}

/** Read the confirmed pool without requesting the trader's accounts. */
export function quoteDevnetSwap(
  options: DevnetQuoteOptions,
): Promise<DevnetSwapQuote>;

/** Recheck the original in-memory quote, both trader ATAs and the minimum.
 * Call before wallet signing, alongside the Capsule and signing checks.
 * Never accept a quote object received from a third party.
 */
export function assertFreshDevnetQuote(
  quote: DevnetSwapQuote,
  connection: DevnetQuoteConnection,
): Promise<void>;
