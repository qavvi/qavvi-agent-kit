export interface SignerBudget {
  readonly messageBytes: number;
  readonly mlDsa44: number;
  readonly ed25519: number;
  readonly signerBytes: number;
  readonly wireBytes: number;
  readonly limitBytes: number;
  readonly remainingBytes: number;
  readonly fitsSizeLimit: boolean;
}
/** Arithmetic v2 size estimate only. No message construction or chain validation. */
export function planSignerBudget(input: {
  messageBytes: number; mlDsa44: number; ed25519?: number;
}): SignerBudget;
/** Checks v2 signatures locally, without contacting a network or validating instruction intent. */
export function inspectSignerBudget(wire: Uint8Array): {
  readonly current: SignerBudget;
  readonly signaturesVerified: true;
  readonly feePayerScheme: "ML-DSA-44" | "Ed25519";
  readonly allMlDsa44AtSameMessageSize: SignerBudget;
};
export type BenchmarkScheme = "mlDsa44" | "ed25519";
export type BenchmarkStage = "processed" | "confirmed" | "finalized";
export type BenchmarkMetric = "signMs" | "verifyMs" | "acceptMs" | "processedMs" |
  "confirmedMs" | "finalizedMs" | "wireBytes" | "base64Bytes" | "messageBytes" |
  "signatureBytes" | "feeLamports" | "computeUnitsConsumed";
export type BenchmarkAttempt = Record<BenchmarkMetric, number | null> & {
  pair: number; order: number; scheme: BenchmarkScheme; sender: string;
  recipient: string; lamports: number; transactionId: string | null; wireBase64: string | null;
  observations: {ms: number; status: BenchmarkStage | null; slot: number | null}[];
  sentAt: string | null; slot: number | null; status: "finalized" | "failed";
  error: string | null; record: unknown; firstStatus: BenchmarkStage | null;
};
export interface BenchmarkRun {
  schema: "qavvi.edgenet.benchmark.v1"; network: "edgenet"; genesisHash: string;
  rpc: "https://edgenet.solana.com"; startedAt: string; finishedAt: string;
  pairs: number; lamports: number; pollMs: number; timeoutMs: number;
  minSpacingMs: number; warmupIterations: number; error: string | null;
  rpcVersion: {"solana-core": string; "feature-set": number} | null;
  node: string; platform: string; arch: string; senders: Record<BenchmarkScheme, string>;
  recipient: string; funding: unknown; attempts: BenchmarkAttempt[];
}
export type BenchmarkMeasures = Record<BenchmarkMetric, {
  n: number; median: number | null; p95: number | null; min: number | null; max: number | null;
}>;
export type BenchmarkSummary = Record<BenchmarkScheme, BenchmarkMeasures & {
  attempts: number; finalized: number; failed: number; missing: number;
  firstStatus: Record<BenchmarkStage, number>;
}> & {
  pairs: number; completePairs: number; incompletePairs: number;
  delta: BenchmarkMeasures; deltaEdFirst: BenchmarkMeasures; deltaMlFirst: BenchmarkMeasures;
};
/** Checks the measurement schema. Use verifyBenchmark for signed evidence. */
export function validateBenchmark(run: unknown): BenchmarkRun;
export function summarizeBenchmark(run: unknown): BenchmarkSummary;
type BenchmarkOptions = {
  /** Recheck finalized Edgenet records. Loaded byte counts must match when both are known. */
  rpc?: boolean;
  /** Counts accepted RPC records, including the funding split. */
  onProgress?: (verified: number, total: number) => void;
};
export interface BenchmarkVerification {
  verification: "offline-snapshot" | "finalized-rpc";
  network: "edgenet"; genesisHash: string;
  verifiedTransfers: number; rpcFinalizedTransfers: number; failedAttempts: number;
  verifiedFundingTransfer: true; rpcFinalizedFundingTransfer: boolean;
  summary: BenchmarkSummary; limits: string[];
  /** Present only after matching an independently supplied file digest. */
  archiveSha256?: string;
}
/**
 * Check the original UTF-8 file (up to 8 MiB) against a lowercase SHA-256
 * hex digest before parsing or RPC. Timings remain runner observations.
 */
export function verifyBenchmark(
  run: Uint8Array,
  options: BenchmarkOptions & { expectedSha256: string },
): Promise<BenchmarkVerification & { archiveSha256: string }>;
/**
 * Checks transfers in a benchmark object or up to 8 MiB of original UTF-8
 * JSON bytes (Uint8Array). Only bytes retain duplicate keys and number tokens.
 * RPC mode reads only the pinned cluster.
 */
export function verifyBenchmark(
  run: unknown,
  options?: BenchmarkOptions & { expectedSha256?: never },
): Promise<BenchmarkVerification>;
/**
 * Verify the full pinned archive offline and extract one successful measured
 * transfer by its exact ID. The compact JSON record and signed wire have
 * separate digests. Neither proves current network state or finality.
 */
export function extractBenchmarkTransfer(
  archive: Uint8Array,
  options: { expectedSha256: string; expectedTransactionId: string },
): {
  verification: "offline-snapshot";
  network: "edgenet";
  archiveSha256: string;
  recordSha256: string;
  wireSha256: string;
  recordBytes: Uint8Array;
  wire: Uint8Array;
};
