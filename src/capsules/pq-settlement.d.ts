export interface DevnetPqSwapTerms {
  /** Expected Ed25519 transaction ID, captured before submission. */
  readonly signature: string;
  readonly feePayer: string;
  /** Vector account PDA that owns the two associated token accounts. */
  readonly authority: string;
  readonly pool: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly source: string;
  readonly destination: string;
  readonly inputVault: string;
  readonly outputVault: string;
  readonly inputDecimals: number;
  readonly outputDecimals: number;
  /** Exact debit in raw input token units. */
  readonly amountIn: string;
  /** Signed floor in raw output token units. */
  readonly minimumAmountOut: string;
}

export interface SettledDevnetPqSwap extends DevnetPqSwapTerms {
  readonly kind: "raydium-swap";
  readonly network: "devnet";
  readonly slot: number;
  /** Network fee in lamports. */
  readonly fee: number;
  /** Finalized credit in raw output token units. */
  readonly amountOut: string;
}

/** Internal balance accounting only. The caller must verify the transaction, signatures and route. */
export function checkRaydiumBalances(
  meta: {
    readonly fee: number;
    readonly preBalances: readonly number[];
    readonly postBalances: readonly number[];
    readonly preTokenBalances: readonly unknown[];
    readonly postTokenBalances: readonly unknown[];
    readonly innerInstructions: readonly unknown[];
  },
  path: {
    readonly keys: readonly string[];
    readonly accounts: readonly string[];
    readonly data: Uint8Array;
    readonly raydium: string;
  },
  expected: Omit<DevnetPqSwapTerms, "signature" | "feePayer" | "pool">,
  instructionIndex?: number,
): string;

/**
 * Read-only settlement check for one Vector-authorized devnet CPMM swap.
 * Verify the Vector key, nonce and ML-DSA-44 signature separately against
 * the same transaction. A pending lookup throws with code QAVVI_NOT_FINALIZED.
 */
export function verifyDevnetPqSwapSettlement(
  options: DevnetPqSwapTerms & {
    /** Exact V1 transaction, including its trailing fee payer signature. */
    readonly signedTransaction: Uint8Array;
    /** Positive decimal u64 in lamports. */
    readonly maxFeeLamports: string;
    /** For trusted transports and offline tests. Defaults to global fetch. */
    readonly fetch?: typeof globalThis.fetch;
  },
): Promise<SettledDevnetPqSwap>;
