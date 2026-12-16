import type {
  HardwareVerifier,
  SwapPolicy,
  TokenPolicy,
  TransactionPolicy,
} from "./solana.js";
import type { PrivateSolanaReview } from "./review.js";

interface SettlementRecord {
  readonly slot: number;
  /** Transaction fee in lamports. */
  readonly fee: number;
  readonly signature: string;
  /** True only when a supplied hardware verifier accepted the worker evidence. */
  readonly hardwareVerified: boolean;
  readonly sender: string;
}

export interface SettledSolTransfer extends SettlementRecord {
  readonly kind: "sol-transfer";
  readonly recipient: string;
  readonly lamports: string;
}

export interface SettledTokenTransfer extends SettlementRecord {
  readonly kind: "spl-transfer";
  readonly recipient: string;
  readonly mint: string;
  readonly decimals: number;
  readonly source: string;
  readonly destination: string;
  /** Amount transferred in raw token units. */
  readonly amount: string;
}

export interface SettledRaydiumSwap extends SettlementRecord {
  readonly kind: "raydium-swap";
  readonly pool: string;
  readonly inputMint: string;
  readonly outputMint: string;
  readonly inputDecimals: number;
  readonly outputDecimals: number;
  readonly source: string;
  readonly destination: string;
  readonly inputVault: string;
  readonly outputVault: string;
  /** Exact input in raw input token units. */
  readonly amountIn: string;
  /** Minimum encoded in the signed instruction, in raw output units. */
  readonly minimumAmountOut: string;
  /** Actual destination credit, in raw output units. */
  readonly amountOut: string;
}

type Settlement<P extends TransactionPolicy> = P extends SwapPolicy
  ? SettledRaydiumSwap
  : P extends TokenPolicy
    ? SettledTokenTransfer
    : SettledSolTransfer;

export type DevnetSettlement<P extends TransactionPolicy = TransactionPolicy> =
  Settlement<P>;

export type MainnetSettlement<P extends TransactionPolicy = TransactionPolicy> =
  Settlement<P> & {
    readonly network: "mainnet-beta";
    readonly hardwareVerified: true;
  };

/**
 * Read-only mainnet verification using the fixed Solana public RPC.
 * Requires a trusted TDX verifier and the wallet's independent signature.
 * Never requests a signature or broadcasts a transaction.
 */
export function verifyMainnetSettlement<P extends TransactionPolicy>(options: {
  readonly review: PrivateSolanaReview<P>;
  readonly workerPin: string;
  readonly verifyHardware: HardwareVerifier;
  readonly expectedSignature: string;
  readonly expectedChallenge?: string;
  readonly maxFeeLamports?: string;
}): Promise<MainnetSettlement<P>>;

/**
 * Verify a SOL or classic SPL transfer or direct Raydium CPMM swap on devnet.
 * RPC sees the transaction ID and supplies the slot, finality and balances.
 * A missing record throws with code QAVVI_NOT_FINALIZED. Never broadcasts.
 */
export function verifyDevnetSettlement<P extends TransactionPolicy>(options: {
  readonly review: PrivateSolanaReview<P>;
  readonly workerPin: string;
  readonly verifyHardware?: HardwareVerifier;
  readonly signature: string;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<DevnetSettlement<P>>;

/**
 * Match a wallet's signed swap bytes and hardware review to the finalized
 * devnet record. A missing record throws with code QAVVI_NOT_FINALIZED.
 * Never broadcasts or authorizes another signature.
 */
export function verifyDevnetSwapSettlement(options: {
  readonly review: PrivateSolanaReview<SwapPolicy>;
  readonly workerPin: string;
  readonly verifyHardware: HardwareVerifier;
  /** Complete serialized bytes returned by signWithWallet. */
  readonly signedTransaction: Uint8Array;
  /** The challenge issued independently for this wallet session. */
  readonly expectedChallenge?: string;
  /** Optional positive decimal u64 network fee cap in lamports. */
  readonly maxFeeLamports?: string;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<SettledRaydiumSwap & { readonly hardwareVerified: true }>;
