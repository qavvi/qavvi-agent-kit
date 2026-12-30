import type { QuantumAudit, QuantumAuditOptions } from "./pq-audit.js";
import type {
  QuantumBudgetOptions,
  QuantumBudgetPlan,
  QuantumComparisonOptions,
  QuantumBudgetComparison,
} from "./pq-budget.js";
import type {
  EdgenetSimulationOptions,
  EdgenetSimulationReport,
} from "./readiness-simulate.js";
export * from "./pq-audit.js";
export * from "./pq-budget.js";

export interface QuantumMeasurementOptions extends QuantumBudgetOptions {
  /** One trusted check set per record, in order. */
  readonly checks?: readonly QuantumAuditOptions[];
  /** Require signed instruction authorization, including prior state for Vector. */
  readonly requireAuthorization?: boolean;
}

export interface QuantumMeasurement {
  readonly kind: QuantumAudit["kind"];
  readonly workload: string;
  readonly reports: readonly QuantumAudit[];
  readonly authorizationVerified: boolean;
  readonly budget: QuantumBudgetPlan;
  /** Indicates CU policy compliance. See individual reports for trust boundaries. */
  readonly passes: boolean;
  readonly violations: readonly string[];
}

/** Offline. Requires 1 to 128 distinct successful records with matching layouts. */
export function measureQuantumTransactions(
  records: readonly unknown[],
  options?: QuantumMeasurementOptions,
): QuantumMeasurement;

export interface QuantumTransactionComparisonOptions
  extends QuantumComparisonOptions {
  readonly baselineChecks?: readonly QuantumAuditOptions[];
  readonly currentChecks?: readonly QuantumAuditOptions[];
  readonly requireAuthorization?: boolean;
}

export interface QuantumTransactionComparison extends QuantumBudgetComparison {
  readonly kind: QuantumAudit["kind"];
  readonly workload: string;
  readonly baselineIds: readonly string[];
  readonly currentIds: readonly string[];
  /** Diagnostic Vector CU changes per top-level instruction. Null for native v2. */
  readonly stageDeltas:
    | readonly (Omit<NonNullable<QuantumAudit["stages"]>[number], "units"> & {
        readonly baselineMedian: number;
        readonly currentMedian: number;
        readonly medianDelta: number;
        readonly p95Delta: number;
      })[]
    | null;
  readonly authorizationVerified: boolean;
}

/** Offline. Disallows overlapping transaction IDs or mixed workload fingerprints. */
export function compareQuantumTransactions(
  baselineRecords: readonly unknown[],
  currentRecords: readonly unknown[],
  options?: QuantumTransactionComparisonOptions,
): QuantumTransactionComparison;

export interface QuantumSimulationInputChecks {
  readonly format: "json" | "binary";
  /** SHA-256 of the original file, including any JSON whitespace. */
  readonly expectedSha256: string;
  /** Independently reviewed signed v2 message ID. */
  readonly expectedTransactionId: string;
}

/** Offline. Check the original bytes and native v2 signatures and return a
 * separate signed wire copy. Does not verify execution or send a request. */
export function verifyQuantumSimulationInput(
  input: Uint8Array,
  checks: QuantumSimulationInputChecks,
): Uint8Array;

export interface QuantumSimulationOptions
  extends QuantumBudgetOptions,
    EdgenetSimulationOptions {
  /** Check the signed v2 message ID before any request. Re-signing can preserve this ID. */
  readonly expectedTransactionId?: string;
  /** Reject before any RPC if the planned attempts cannot meet minSamples.
   * Defaults to false so callers can still measure an undersized batch. */
  readonly requireFeasibleSamples?: boolean;
}
export interface QuantumSimulation {
  readonly transactionId: string;
  readonly simulation: EdgenetSimulationReport;
  readonly budget: QuantumBudgetPlan | null;
  readonly executionVerified: false;
  readonly finalityVerified: false;
  readonly passes: boolean;
  readonly violations: readonly string[];
}

/** Sends a copy without transaction signatures to public Edgenet. Account keys,
 * instructions and embedded signatures are visible. No signing or broadcasting.
 * A failed or unmetered attempt suppresses the entire recommendation.
 * A successful sample above an explicit signed compute limit rejects
 * the promise without returning a partial report. */
export function simulateQuantumBudget(
  wire: Uint8Array,
  options?: QuantumSimulationOptions,
): Promise<QuantumSimulation>;
