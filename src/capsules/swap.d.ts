import type { TokenConnection } from "./token.js";

interface SwapRoute {
  readonly genesisHash: string;
  readonly sender: string;
  /** Canonical Raydium CPMM pool and fee configuration. */
  readonly pool: string;
  readonly ammConfig: string;
  readonly inputMint: string;
  readonly outputMint: string;
}

export interface SwapPolicy extends SwapRoute {
  readonly kind: "raydium-swap";
  readonly inputDecimals: number;
  readonly outputDecimals: number;
  /** Positive u64 strings in the respective mint's smallest units. */
  readonly maxAmountIn: string;
  readonly minAmountOut: string;
}

export interface SwapMessageOptions extends SwapRoute {
  /** Exact input and minimum output, in the respective mint's smallest units. */
  readonly amountIn: string;
  readonly minimumAmountOut: string;
  readonly recentBlockhash: string;
  readonly format?: "legacy" | "v0";
}

export interface SolanaSwap extends SwapMessageOptions {
  readonly kind: "raydium-swap";
  readonly inputDecimals: number;
  readonly outputDecimals: number;
  readonly format: "legacy" | "v0";
  readonly program: string;
  readonly authority: string;
  readonly source: string;
  readonly destination: string;
  readonly inputVault: string;
  readonly outputVault: string;
  readonly observation: string;
}

export function normalizeSwapPolicy(value: SwapPolicy): SwapPolicy;
export function createSwapMessage(options: SwapMessageOptions): Uint8Array;
/** Decode the unsigned message and check it against the caller's trusted policy. */
export function reviewSwap(message: Uint8Array, policy: SwapPolicy): SolanaSwap;
/** Read the confirmed pool, mints, token accounts and vaults before signing. */
export function assertSwapAccounts(
  transfer: SolanaSwap,
  connection: TokenConnection,
): Promise<number>;
