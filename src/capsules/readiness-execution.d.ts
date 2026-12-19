export interface ReadinessAccountDelta {
  readonly accountIndex: number;
  readonly address: string;
  /** Decimal strings in lamports. deltaLamports is signed. */
  readonly preLamports: string;
  readonly postLamports: string;
  readonly deltaLamports: string;
}

/** Decode a bounded canonical base64 transaction from a getTransaction result.
 * Use inspectReadiness or verifyReadinessExecution to check the signatures. */
export function signedBytesFromRecord(record: unknown): Uint8Array;

export interface ReadinessTransfer {
  readonly sender: string;
  readonly recipient: string;
  readonly lamports: string;
}

export interface ReadinessExecution {
  readonly transactionId: string;
  readonly slot: number;
  readonly feeLamports: number;
  readonly computeUnitsConsumed: number | null;
  readonly execution: "success" | "failed";
  readonly source: "snapshot" | "edgenet";
  /** Only the pinned Edgenet RPC can report finalized commitment here. */
  readonly rpcFinalized: boolean;
  readonly verification: "system-transfers" | "edgenet-swap" | "reported-only";
  /** Local balance arithmetic given the record's inputs. No validator replay. */
  readonly balanceReplayVerified: boolean;
  readonly accountDeltas: readonly ReadinessAccountDelta[];
  /** Only locally checked, successful transfers are listed. */
  readonly transfers: readonly ReadinessTransfer[];
  readonly tokenTransfer: {
    readonly source: string;
    readonly destination: string;
    readonly mint: string;
    /** Raw SPL base units. */
    readonly amount: string;
    readonly decimals: number;
  } | null;
  readonly limits: readonly string[];
}

/** Check a raw getTransaction result with base64 encoding against independently supplied
 * signed bytes. The snapshot cannot prove the network, slot, execution or finality. */
export function verifyReadinessExecution(
  wire: Uint8Array,
  record: unknown,
): ReadinessExecution;

/** Sends the transaction ID to the pinned Edgenet RPC for a finalized read.
 * Nothing is submitted. Unsafe JSON numeric balances are rejected. */
export function fetchReadinessExecution(
  wire: Uint8Array,
  options?: { readonly signal?: AbortSignal },
): Promise<{ readonly report: ReadinessExecution; readonly record: unknown }>;

/** Read a finalized transaction by public ID, verify signatures and recompute
 * the ID from the returned wire. This cannot establish prior wallet consent. */
export function lookupEdgenetExecution(
  transactionId: string,
  options?: { readonly signal?: AbortSignal },
): Promise<{
  readonly wire: Uint8Array;
  readonly report: ReadinessExecution;
  readonly record: unknown;
}>;
