export type SampleSummary = {
  count: number;
  sum: number;
  max: number;
  min: number;
  samples: Uint32Array;
};

export const maxWorkerSamples = 100_000;

// The v1 transaction in this benchmark has a limit of 1.4M CU.
export function checkUnits(units: number) {
  if (!Number.isSafeInteger(units) || units <= 0 || units > 1_400_000)
    throw new Error("Invalid compute unit measurement");
}

export function workerSizes(
  count: number,
  parallel: number,
  personalScore?: number,
) {
  if (
    !Number.isSafeInteger(parallel) ||
    parallel < 1 ||
    parallel > 4 ||
    !Number.isSafeInteger(count) ||
    count < parallel ||
    count > parallel * maxWorkerSamples
  )
    throw new Error(
      "Use one to four workers and at most 100,000 simulations per worker",
    );
  if (personalScore !== undefined) checkUnits(personalScore);
  return Array.from(
    { length: parallel },
    (_, i) => Math.floor(count / parallel) + Number(i < count % parallel),
  );
}

// Merge raw CU counts, never worker percentiles. No transaction bytes or
// authorization data enter this array. At most 400,000 u32s (1.6 MB).
export function distribution(
  results: readonly SampleSummary[],
  requested: number,
  personalScore?: number,
) {
  const limits = workerSizes(requested, results.length, personalScore);
  const merged = new Uint32Array(requested);
  let count = 0;
  let total = 0;
  let below = 0;
  for (const [index, result] of results.entries()) {
    const { samples } = result;
    if (
      !(samples instanceof Uint32Array) ||
      samples.length < 1 ||
      samples.length > limits[index]! ||
      samples.length !== result.count
    )
      throw new Error("Invalid worker sample count");
    let sum = 0;
    let min = Infinity;
    let max = 0;
    for (const units of samples) {
      checkUnits(units);
      sum += units;
      min = Math.min(min, units);
      max = Math.max(max, units);
      if (personalScore !== undefined && units < personalScore) below++;
    }
    if (sum !== result.sum || min !== result.min || max !== result.max)
      throw new Error("Inconsistent worker statistics");
    merged.set(samples, count);
    count += result.count;
    total += sum;
  }
  // Workers may stop early on a time limit or a winning trial.
  const sorted = merged.subarray(0, count).sort();
  const middle = Math.floor(count / 2);
  const median =
    count % 2 === 1
      ? sorted[middle]!
      : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return {
    count,
    min: sorted[0]!,
    max: sorted[count - 1]!,
    mean: Number((total / count).toFixed(2)),
    median,
    p95: sorted[Math.ceil((95 * count) / 100) - 1]!,
    personalScore: personalScore ?? null,
    belowPersonalScore: personalScore === undefined ? null : below,
  };
}
