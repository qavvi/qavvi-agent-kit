export interface QuantumBudgetOptions {
  /** Integer basis points added to the highest observed CU, 0 to 10,000. Default 1,000 (10%). */
  readonly headroomBps?: number;
  /** Hard ceiling on the proposed limit, 1 to 1,400,000 CU. Default 1,400,000. */
  readonly maxUnits?: number;
  /** Minimum successful observations per sample set, 1 to 400,000. Default 1. */
  readonly minSamples?: number;
}

export interface QuantumBudgetPlan {
  readonly count: number;
  readonly min: number;
  /** Arithmetic mean of the middle pair for an even number of samples. */
  readonly median: number;
  /** Value at the one-based rank ceil(0.95 * count). */
  readonly p95: number;
  readonly max: number;
  readonly mean: number;
  readonly headroomBps: number;
  readonly maxUnits: number;
  readonly minSamples: number;
  /** Maximum observed CU plus margin rounded up. Never clamped to the ceiling. */
  readonly requiredUnits: number;
  /** Null if there are too few observations or the requested headroom does not fit. */
  readonly recommendedLimit: number | null;
  readonly passes: boolean;
  readonly violations: readonly string[];
}

/**
 * Plan from 1 to 400,000 successful observations of one workload.
 * The caller validates the evidence. Each sample is an integer from 1 to
 * 1,400,000 consumed CU. Invalid inputs throw. Simulate the exact transaction
 * with the selected limit before submitting it.
 */
export function planQuantumBudget(
  samples: readonly number[],
  options?: QuantumBudgetOptions,
): QuantumBudgetPlan;

export interface QuantumComparisonOptions extends QuantumBudgetOptions {
  /** Allowed increase for each of median and p95, 0 to 10,000 basis points. Default 0. */
  readonly maxRegressionBps?: number;
}

export interface QuantumBudgetComparison {
  readonly baseline: QuantumBudgetPlan;
  readonly current: QuantumBudgetPlan;
  readonly maxRegressionBps: number;
  /** Current median minus baseline median in CU. Negative means lower consumption. */
  readonly medianDelta: number;
  /** Current p95 minus baseline p95 in CU. Negative means lower consumption. */
  readonly p95Delta: number;
  /** Both individual plans pass and neither metric exceeds its tolerance. */
  readonly passes: boolean;
  readonly violations: readonly string[];
}

/** Compare independent samples from the same workload. Exact equality passes. */
export function compareQuantumBudgets(
  baselineSamples: readonly number[],
  currentSamples: readonly number[],
  options?: QuantumComparisonOptions,
): QuantumBudgetComparison;
