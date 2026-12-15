import type { HardwareVerifier, TransferPolicy } from "./solana.js";
import type { PrivateSolanaReview } from "./review.js";

export interface DevnetSettlement {
  readonly slot: number;
  /** Transaction fee in lamports. */
  readonly fee: number;
  readonly signature: string;
  /** True only when a supplied hardware verifier accepted the worker evidence. */
  readonly hardwareVerified: boolean;
}

/**
 * Check a native SOL transfer against the finalized devnet RPC record.
 * RPC sees the transaction ID and supplies the slot, finality and balances.
 * A missing record throws with code QAVVI_NOT_FINALIZED. Never broadcasts.
 */
export function verifyDevnetSettlement(options: {
  readonly review: PrivateSolanaReview<TransferPolicy>;
  readonly workerPin: string;
  readonly verifyHardware?: HardwareVerifier;
  readonly signature: string;
  readonly fetch?: typeof globalThis.fetch;
}): Promise<DevnetSettlement>;
