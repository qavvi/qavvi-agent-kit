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

/** Decode a UTF-8 getTransaction result (512 KiB maximum) before JSON
 * parsing can discard duplicate keys or round execution integers.
 * Checks the optional transactionIndex and preserves its original representation.
 * This only decodes the archive. Check signatures and execution separately. */
export function parseReadinessRecord(bytes: Uint8Array): {
  readonly wire: Uint8Array;
  readonly record: unknown;
};

export interface ReadinessTransfer {
  readonly sender: string;
  readonly recipient: string;
  readonly lamports: string;
}

export interface ReadinessTransferBudget {
  readonly expectedFeePayer: string;
  readonly expectedSolTransfer: ReadinessTransfer;
  /** Inclusive fee ceiling, a positive decimal u64 string in lamports. */
  readonly maxFeeLamports: string;
}

export interface ReadinessBudgetReport extends ReadinessExecution {
  readonly execution: "success";
  readonly verification: "system-transfers";
  readonly balanceReplayVerified: true;
  readonly transferBudget: {
    readonly sponsored: boolean;
    /** Without a sponsor, both debits describe the same account. */
    readonly feePayerDebitLamports: string;
    readonly senderDebitLamports: string;
    readonly feeWithinLimit: true;
  };
}

export interface ReadinessExecution {
  readonly transactionId: string;
  readonly slot: number;
  readonly feeLamports: number;
  /** RPC-reported usage, null if absent. A successful v1 or v2 result
   * must respect any explicit signed limit when usage is present. */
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

/** Match a base64 getTransaction result to independently supplied signed bytes.
 * Use parseReadinessRecord on raw files first. An object cannot reveal lost keys
 * or numeric precision. Optional signature and transactionId must match the wire.
 * The record must supply version, slot, transaction and meta. Metadata needs
 * its own err, fee and complete preBalances and postBalances arrays.
 * An absent or null transactionIndex means unknown. Zero is valid.
 * Only v1 snapshots also accept canonical unsigned decimal strings for slot,
 * transactionIndex, fee, compute units and lamport balances. All must fit
 * nonnegative safe integers. A reported meta.loadedAccountsDataSize must
 * be a numeric uint32. Success must fit any signed account data limit.
 * A snapshot cannot prove the network, slot, execution or finality. */
export function verifyReadinessExecution(
  wire: Uint8Array,
  record: unknown,
): ReadinessExecution;

/** Match one signed direct SOL order and its payer, replay reported
 * balances and require the reported fee to fit the ceiling. Throws on
 * mismatch. A local record cannot establish execution or settlement. */
export function verifyReadinessTransferBudget(
  wire: Uint8Array,
  record: unknown,
  policy: ReadinessTransferBudget,
): ReadinessBudgetReport;

export interface ReadinessTransferPairReport extends ReadinessBudgetReport {
  readonly source: "snapshot";
  readonly rpcFinalized: false;
  /** Zero is the first position. Null means both positions are unknown. */
  readonly transactionIndex: number | null;
  readonly solReferenceMatched: true;
  readonly independentSourcesVerified: false;
}

/** Replay two numeric snapshots against the same signed bytes, order and fee
 * ceiling. Requires equal slots, positions, fees, compute, loaded byte counts
 * and every pre/post lamport balance. Missing and null counts or positions
 * are unknown.
 * Use parseReadinessRecord on both files. Agreement cannot establish source
 * independence, block inclusion or finality. Makes no RPC requests. */
export function verifyReadinessTransferPair(
  wire: Uint8Array,
  record: unknown,
  reference: unknown,
  policy: ReadinessTransferBudget,
): ReadinessTransferPairReport;

/** Sends the transaction ID to the pinned Edgenet RPC for a finalized read.
 * Rejects v1 before making a request and rejects unsafe numeric balances.
 * With transferBudget, checks the signed order before the read and
 * requires successful balance replay within the fee ceiling afterwards.
 * Nothing is submitted. */
export function fetchReadinessExecution(
  wire: Uint8Array,
  options: {
    readonly signal?: AbortSignal;
    readonly transferBudget: ReadinessTransferBudget;
  },
): Promise<{ readonly report: ReadinessBudgetReport; readonly record: unknown }>;
export function fetchReadinessExecution(
  wire: Uint8Array,
  options?: { readonly signal?: AbortSignal; readonly transferBudget?: never },
): Promise<{ readonly report: ReadinessExecution; readonly record: unknown }>;

/** Read a finalized transaction by public ID, verify signatures and recompute
 * the ID from the returned wire. Rejects v1 after retrieval because an ID
 * alone does not identify the version. This cannot establish wallet consent. */
export function lookupEdgenetExecution(
  transactionId: string,
  options?: { readonly signal?: AbortSignal },
): Promise<{
  readonly wire: Uint8Array;
  readonly report: ReadinessExecution;
  readonly record: unknown;
}>;
