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
  /** Minimum return in output mint base units, as a positive u64 decimal
   * string. The instruction enforces the higher of this and the slippage floor. */
  readonly targetAmountOut?: string;
  /** Integer from 0 to 500. The output floor rounds up. */
  readonly slippageBps: number;
  /** Independently pinned pool trade fee per million, defaults to 2500. */
  readonly expectedFeeRatePpm?: number;
}

interface PoolEstimate {
  readonly slot: number;
  readonly amountIn: string;
  readonly expectedAmountOut: string;
  readonly minimumAmountOut: string;
  /** Pool fee in raw input mint units. Network fees are separate. */
  readonly feeAmount: string;
  readonly feeRatePpm: number;
  readonly slippageBps: number;
  /** Local freshness limit in Unix milliseconds. */
  readonly expiresAt: number;
}

export type DevnetPair = "WSOL-USDC" | "USDC-WSOL";

export interface DevnetPoolQuote extends PoolEstimate {
  readonly direction: DevnetPair;
  readonly pool: string;
  readonly ammConfig: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputDecimals: number;
  readonly outputDecimals: number;
}

/** Read the fixed WSOL/USDC pool. No trader information or transaction. */
export function getDevnetPoolQuote(options: {
  connection: Pick<
    DevnetQuoteConnection,
    "getGenesisHash" | "getMultipleAccountsInfoAndContext"
  >;
  direction: DevnetPair;
  amountIn: string;
  slippageBps: number;
}): Promise<DevnetPoolQuote>;

export interface DevnetSwapQuote extends PoolEstimate {
  readonly policy: SwapPolicy;
  readonly message: Uint8Array;
  readonly swap: SolanaSwap;
  readonly blockSlot: number;
  /** The blockhash can expire sooner than the local quote. */
  readonly lastValidBlockHeight: number;
}

/** Read the confirmed pool and build an unsigned transaction for this trader.
 * Throws with code QAVVI_TARGET_NOT_MET if the estimate is below the target. */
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

export { mainnetPool, mainnetAmmConfig } from "./mainnet-quote.js";

/** Read the fixed reference market through a trusted wallet RPC connection. */
export function getMainnetPoolQuote(options: {
  connection: Pick<
    DevnetQuoteConnection,
    "getGenesisHash" | "getMultipleAccountsInfoAndContext"
  >;
  amountIn: string;
  slippageBps: number;
}): Promise<import("./mainnet-quote.js").MainnetSwapQuote>;
