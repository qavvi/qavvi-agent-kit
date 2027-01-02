/** A bilateral fixed-price offer on the pinned Solana Edgenet cluster. */
export interface EdgenetSwapIntent {
  /** Canonical ML-DSA-44 address paying SOL and the two-signature network fee. */
  readonly buyer: string;
  /** Canonical ML-DSA-44 address transferring the classic SPL test token. */
  readonly seller: string;
  readonly mint: string;
  /** Positive decimal integer lamports, up to 1000000000, excluding fees. */
  readonly lamports: string;
  /** Positive decimal integer amount in base units of the test mint. */
  readonly tokenAmount: string;
  readonly decimals: 6;
}

export interface EdgenetSwapTerms extends EdgenetSwapIntent {
  readonly blockhash: string;
}

export interface EdgenetSwapPlan {
  readonly network: "edgenet";
  readonly genesisHash: string;
  readonly terms: EdgenetSwapTerms;
  /** Unsigned. Keep a separate copy of the exact terms before wallet review. */
  readonly message: Uint8Array;
  readonly lastValidBlockHeight: number;
  readonly slot: number;
  readonly feeLamports: 10000;
  readonly broadcastSupported: false;
}

export interface EdgenetSwapMessageInspection extends EdgenetSwapTerms {
  readonly source: string;
  readonly destination: string;
  readonly feePayer: string;
  readonly transactionId: string;
}

export interface EdgenetSwapInspection extends EdgenetSwapMessageInspection {
  readonly version: 2;
  readonly feePayerScheme: "ML-DSA-44";
  readonly messageSha256: string;
  readonly signaturesVerified: true;
  readonly allMlDsa44: true;
}

export interface EdgenetSwapSignature {
  readonly publicKey: Uint8Array;
  /** ML-DSA-44 signature over the whole message with this signer's address as context. */
  readonly signature: Uint8Array;
}

export interface EdgenetSwapExpected {
  /** Exact independently approved terms, including the recent blockhash. */
  readonly terms: EdgenetSwapTerms;
  readonly transactionId: string;
  readonly wire: Uint8Array;
}

export interface EdgenetSwapSettlement<
  Finalized extends boolean,
> extends EdgenetSwapInspection {
  readonly slot: number;
  readonly feeLamports: 10000;
  readonly buyerDebitLamports: number;
  readonly sellerCreditLamports: number;
  readonly buyerTokenCredit: string;
  readonly sellerTokenDebit: string;
  readonly finalized: Finalized;
}

/** Check the pinned cluster, feature, public keys, accounts, rent and network fee.
 * Returns an unsigned plan. No signing, simulation or submission. */
export function planEdgenetSwap(
  input: EdgenetSwapIntent & {
    readonly buyerPublicKey: Uint8Array;
    readonly sellerPublicKey: Uint8Array;
  },
): Promise<EdgenetSwapPlan>;

/** Reconstruct the unsigned 310-byte message offline. No chain state check. */
export function buildEdgenetSwap(terms: EdgenetSwapTerms): Uint8Array;

/** Compare every byte to a canonical reconstruction from trusted terms. */
export function inspectEdgenetSwapMessage(
  message: Uint8Array,
  expected: EdgenetSwapTerms,
): EdgenetSwapMessageInspection;

/** Verify and attach two caller-supplied signatures. Never signs or sends. */
export function assembleEdgenetSwap(input: {
  readonly terms: EdgenetSwapTerms;
  readonly buyer: EdgenetSwapSignature;
  readonly seller: EdgenetSwapSignature;
}): Uint8Array;

/** Offline verification of both ML-DSA-44 signers and the two exact instructions. */
export function inspectEdgenetSwap(
  wire: Uint8Array,
  expected: EdgenetSwapTerms,
): EdgenetSwapInspection;

/** Supply one getTransaction result without an RPC wrapper. Any signature
 * or transactionId label must match the swap. A local record cannot establish finality. */
export function inspectEdgenetSwapSettlement(
  record: unknown,
  expected: EdgenetSwapExpected,
): EdgenetSwapSettlement<false>;

export interface EdgenetSwapPairReport extends EdgenetSwapSettlement<false> {
  /** Missing or null in both records means unknown. Zero is a reported value. */
  readonly transactionIndex: number | null;
  readonly computeUnitsConsumed: number | null;
  readonly swapReferenceMatched: true;
  readonly independentSourcesVerified: false;
}

/** Compare two getTransaction results against one approved signed swap offline.
 * Throws on conflicting positions, compute usage, loaded account data sizes
 * or absolute SOL or SPL balances.
 * Agreement cannot establish finality or the independence of the data sources. */
export function verifyEdgenetSwapPair(
  record: unknown,
  reference: unknown,
  expected: EdgenetSwapExpected,
): EdgenetSwapPairReport;

/** Check the approved bytes, execution and both balance legs via the pinned RPC. */
export function verifyEdgenetSwapSettlement(
  expected: EdgenetSwapExpected,
): Promise<EdgenetSwapSettlement<true>>;

/** Read-only public lookup. Reconstructs terms from verified bytes and checks
 * the ID. Use verifyEdgenetSwapSettlement to compare to prior wallet approval. */
export function lookupEdgenetSwap(
  transactionId: string,
): Promise<EdgenetSwapSettlement<true>>;
