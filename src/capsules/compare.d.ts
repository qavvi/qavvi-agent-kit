import type { TransactionPolicy } from "./solana.js";

export interface CompareSolanaMessageOptions {
  /** Original serialized message, authenticated independently with its Capsule. */
  readonly message: Uint8Array;
  readonly policy: TransactionPolicy;
  readonly candidate: Uint8Array;
  /** Defaults to raw message bytes. A full transaction needs one signature slot. */
  readonly format?: "message" | "transaction";
}

export interface SolanaMessageChange {
  readonly field: string;
  readonly before: string;
  readonly after: string;
}

export interface SolanaMessageComparison {
  /** True only for identical serialized message bytes. */
  readonly matches: boolean;
  /** Refers only to the candidate and its fee payer. Even a signed message may differ. */
  readonly signature: "absent" | "unsigned" | "verified";
  /** Diagnostic changes only. Unknown layouts include a generic mismatch. */
  readonly changes: readonly SolanaMessageChange[];
}

/**
 * Local comparison only. Does not authenticate a Capsule, check live accounts
 * or grant approval. Rejects malformed transactions and invalid signatures.
 */
export function compareSolanaMessage(
  options: CompareSolanaMessageOptions,
): SolanaMessageComparison;
