// Budget one workload at a time. The caller supplies measurements from
// successful transactions. No RPC queries, signing or fee estimates here.
const maxSamples = 400_000;
const transactionLimit = 1_400_000;
const bps = 10_000;

function bounded(value, min, max, name) {
  if (
    !Number.isSafeInteger(value) ||
    Object.is(value, -0) ||
    value < min ||
    value > max
  )
    throw Error(`Expected ${name} to be an integer from ${min} to ${max}.`);
  return value;
}

function read(object, key) {
  const field = Object.getOwnPropertyDescriptor(object, key);
  if (!field?.enumerable || !Object.hasOwn(field, "value"))
    throw Error("Expected explicit budget inputs.");
  return field.value;
}

function policy(options, comparison) {
  if (!options || Object.getPrototypeOf(options) !== Object.prototype)
    throw Error("Expected a plain budget options object.");
  const rules = {
    headroomBps: 1000,
    maxUnits: transactionLimit,
    minSamples: 1,
  };
  if (comparison) rules.maxRegressionBps = 0;
  for (const name of Reflect.ownKeys(options)) {
    if (!Object.hasOwn(rules, name)) throw Error("Unknown budget option.");
    const value = read(options, name);
    if (name === "minSamples")
      rules[name] = bounded(value, 1, maxSamples, name);
    else if (name === "maxUnits")
      rules[name] = bounded(value, 1, transactionLimit, name);
    else rules[name] = bounded(value, 0, bps, name);
  }
  return rules;
}

function plan(
  samples,
  { headroomBps, maxUnits, minSamples },
  label = "The batch",
) {
  if (
    !Array.isArray(samples) ||
    Object.getPrototypeOf(samples) !== Array.prototype
  )
    throw Error("Expected a plain array of compute unit measurements.");
  const count = bounded(samples.length, 1, maxSamples, "sample count");
  if (Reflect.ownKeys(samples).length !== count + 1)
    throw Error("Expected a dense array of compute unit measurements.");
  const sorted = new Uint32Array(count);
  let sum = 0;
  for (let i = 0; i < count; i++) {
    // Validate before conversion. Typed arrays would silently round or wrap.
    const units = bounded(read(samples, i), 1, transactionLimit, "sample CU");
    sorted[i] = units;
    sum += units;
  }
  sorted.sort();
  const middle = Math.floor(count / 2);
  const max = sorted[count - 1];
  const requiredUnits = max + Math.ceil((max * headroomBps) / bps);
  const violations = [];
  if (count < minSamples)
    violations.push(
      `${label} has ${count} of the ${minSamples} required samples.`,
    );
  if (requiredUnits > maxUnits)
    violations.push(
      `${label} requires ${requiredUnits} CU, above the ${maxUnits} CU ceiling.`,
    );
  const passes = violations.length === 0;
  return {
    count,
    min: sorted[0],
    median:
      count % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95: sorted[Math.ceil((count * 95) / 100) - 1],
    max,
    mean: sum / count,
    headroomBps,
    maxUnits,
    minSamples,
    requiredUnits,
    recommendedLimit: passes ? requiredUnits : null,
    passes,
    violations,
  };
}

export function planQuantumBudget(samples, options = {}) {
  return plan(samples, policy(options, false));
}

export function compareQuantumBudgets(
  baselineSamples,
  currentSamples,
  options = {},
) {
  const rules = policy(options, true);
  const { maxRegressionBps } = rules;
  const baseline = plan(baselineSamples, rules, "The baseline");
  const current = plan(currentSamples, rules, "The current batch");
  const violations = [...baseline.violations, ...current.violations];
  for (const metric of ["median", "p95"]) {
    // Doubling preserves half-unit medians. Both products are safe integers
    // under the input bounds. A tie at the exact threshold passes.
    if (
      2 * current[metric] * bps >
      2 * baseline[metric] * (bps + maxRegressionBps)
    )
      violations.push(
        `The ${metric} rose from ${baseline[metric]} to ${current[metric]} CU, exceeding the allowed ${maxRegressionBps / 100}% increase.`,
      );
  }
  return {
    baseline,
    current,
    maxRegressionBps,
    medianDelta: current.median - baseline.median,
    p95Delta: current.p95 - baseline.p95,
    passes: violations.length === 0,
    violations,
  };
}
