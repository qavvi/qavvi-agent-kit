export const mainnetPool: "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4";
export const mainnetAmmConfig: "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP";

export interface MainnetSwapQuote {
  readonly network: "mainnet-beta";
  readonly genesisHash: string;
  readonly program: string;
  readonly pool: typeof mainnetPool;
  readonly ammConfig: typeof mainnetAmmConfig;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputDecimals: 9;
  readonly outputDecimals: 6;
  readonly slot: number;
  /** Local freshness limit in Unix milliseconds. Reserves can change sooner. */
  readonly expiresAt: number;
  readonly amountIn: string;
  readonly expectedAmountOut: string;
  readonly minimumAmountOut: string;
  /** Trade fee in WSOL lamports. Network fees and rent are separate. */
  readonly feeAmount: string;
  readonly feeRatePpm: 3000;
  readonly slippageBps: number;
  /** Curve impact before token rounding, excluding fees, rounded up. */
  readonly priceImpactBps: number;
}

/** Read a single low-liquidity Raydium CPMM reference pool on mainnet.
 * Output amounts are raw six-decimal USDC. No wallet, signing or submission.
 */
export function quoteMainnetSwap(options: {
  /** Positive u64 decimal string in WSOL lamports. */
  amountIn: string;
  /** Integer from 0 to 500. The minimum output rounds up. */
  slippageBps: number;
  fetch?: typeof globalThis.fetch;
}): Promise<MainnetSwapQuote>;
