/** Separately trusted transfer terms. Amounts are positive decimal u64 strings. */
export type FinalityIntent = Readonly<{
  /** Base58 first signature for legacy/v0, lowercase hex message ID for Edgenet v2. */
  transactionId: string;
  sender: string;
  recipient: string;
  lamports: string;
  maxFeeLamports: string;
}>;

type ReplayTarget = Readonly<{
  genesisHash: string;
  slot: string;
  blockId: string;
  /** Zero-based index of the first data shred in the batch. */
  firstShredIndex: number;
  /** Zero-based entry in the batch. */
  entryIndex: number;
  /** Zero-based transaction in the entry. */
  transactionIndex: number;
  /** Complete signed transaction from the indicated entry. */
  wire: Uint8Array;
}>;

/** Supply only from trusted local validator execution of this block.
 * Each balance tuple contains decimal lamports in static key order
 * (fee payer, recipient, System Program). */
export type FinalityExecution = ReplayTarget &
  Readonly<{
    /** Trusted replay retains this exact location in the effective execution
     * after any UpdateParent or rollback. Exclude transactions on abandoned paths. */
    retained: true;
    err: null;
    feeLamports: string;
    preBalances: readonly [string, string, string];
    postBalances: readonly [string, string, string];
  }>;

export type FinalityTransfer = Readonly<{
  kind: "sol-transfer";
  transactionId: string;
  sender: string;
  recipient: string;
  lamports: string;
  feeLamports: string;
  payerDebitLamports: string;
  recipientCreditLamports: string;
}> &
  (
    | Readonly<{ format: "legacy" | "v0"; signatureScheme: "Ed25519" }>
    | Readonly<{ format: "edgenet-v2"; signatureScheme: "ML-DSA-44" }>
  );

export function snapshotIntent(input: FinalityIntent): FinalityIntent;
/** Internal consistency check only. Does not establish provenance or finality. */
export function verifyReplaySettlement(
  input: ReplayTarget &
    Readonly<{
      intent: FinalityIntent;
      execution: FinalityExecution;
    }>,
): FinalityTransfer;
