// Offline unless the caller explicitly invokes simulateQuantumBudget.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fields } from "./wire.js";
import { copyEvidence } from "./public-envelope.js";
import { signedWireFromJson } from "./readiness-execution.js";
import { auditQuantumTransaction } from "./pq-audit.js";
import { planQuantumBudget, compareQuantumBudgets } from "./pq-budget.js";
import { inspectReadiness } from "./readiness-inspect.js";
import { benchmarkEdgenet, edgenetSampleCount } from "./readiness-simulate.js";

export { auditQuantumTransaction, planQuantumBudget, compareQuantumBudgets };

function read(object, key) {
  const d = Object.getOwnPropertyDescriptor(object, key);
  if (!d?.enumerable || !Object.hasOwn(d, "value") || d.value === undefined)
    throw Error("Expected explicit inputs.");
  return d.value;
}

function split(options, keys) {
  if (!options || Object.getPrototypeOf(options) !== Object.prototype)
    throw Error("Expected a plain options object.");
  const budget = {},
    additional = {};
  for (const key of Reflect.ownKeys(options)) {
    if (keys.includes(key)) additional[key] = read(options, key);
    else if (["headroomBps", "minSamples", "maxUnits"].includes(key))
      budget[key] = read(options, key);
    else throw Error("Unknown transaction option.");
  }
  if (
    Object.hasOwn(additional, "requireAuthorization") &&
    typeof additional.requireAuthorization !== "boolean"
  )
    throw Error("Expected a boolean authorization requirement.");
  // Validate policy before processing large records or making an RPC request.
  planQuantumBudget([1], budget);
  return [budget, additional];
}

function list(input) {
  if (
    !Array.isArray(input) ||
    Object.getPrototypeOf(input) !== Array.prototype ||
    input.length < 1 ||
    input.length > 128 ||
    Reflect.ownKeys(input).length !== input.length + 1
  )
    throw Error("Expected a dense list of 1 to 128 inputs.");
  return Array.from({ length: input.length }, (_, i) => read(input, i));
}

function group(records, checks, requireAuthorization, seen) {
  const entries = list(records);
  const pins = checks === undefined ? undefined : list(checks);
  if (pins && pins.length !== entries.length)
    throw Error("Pass one set of checks per record.");
  let workload;
  const reports = entries.map((record, i) => {
    const report = auditQuantumTransaction(record, pins?.[i]);
    if (requireAuthorization && !report.authorizationVerified)
      throw Error(
        "Authorization requires trusted Vector state before execution.",
      );
    if (seen.has(report.transactionId))
      throw Error("Duplicate transaction in measurements.");
    seen.add(report.transactionId);
    workload ??= report.workload;
    if (report.workload !== workload)
      throw Error("Cannot combine different transaction workloads.");
    return report;
  });
  return {
    kind: reports[0].kind,
    workload,
    authorizationVerified: reports.every((r) => r.authorizationVerified),
    reports,
  };
}

export function measureQuantumTransactions(records, options = {}) {
  const [limits, { checks, requireAuthorization }] = split(options, [
    "checks",
    "requireAuthorization",
  ]);
  const result = group(records, checks, requireAuthorization, new Set());
  const budget = planQuantumBudget(
    result.reports.map((r) => r.units),
    limits,
  );
  return {
    ...result,
    budget,
    passes: budget.passes,
    violations: budget.violations,
  };
}

// Attribute changes to top-level invocations. Nested calls are already
// included in the parent cost. Stage deltas are diagnostic, not extra gates.
function stageDeltas(before, after) {
  const stages = before.reports[0].stages;
  if (!stages) return null;
  return stages.map(({ index, programId, stage, scheme }) => {
    const units = (group) => group.reports.map((r) => r.stages[index].units);
    const { baseline, current, medianDelta, p95Delta } = compareQuantumBudgets(
      units(before),
      units(after),
      { headroomBps: 0 },
    );
    return {
      index,
      programId,
      stage,
      scheme,
      baselineMedian: baseline.median,
      currentMedian: current.median,
      medianDelta,
      p95Delta,
    };
  });
}

export function compareQuantumTransactions(
  baselineRecords,
  currentRecords,
  options = {},
) {
  const [limits, opts] = split(options, [
    "baselineChecks",
    "currentChecks",
    "requireAuthorization",
    "maxRegressionBps",
  ]);
  if (Object.hasOwn(opts, "maxRegressionBps"))
    limits.maxRegressionBps = opts.maxRegressionBps;
  const seen = new Set();
  const before = group(
    baselineRecords,
    opts.baselineChecks,
    opts.requireAuthorization,
    seen,
  );
  const after = group(
    currentRecords,
    opts.currentChecks,
    opts.requireAuthorization,
    seen,
  );
  if (before.workload !== after.workload)
    throw Error("Baseline and current workloads must match.");
  return {
    kind: after.kind,
    workload: after.workload,
    baselineIds: before.reports.map((r) => r.transactionId),
    currentIds: after.reports.map((r) => r.transactionId),
    stageDeltas: stageDeltas(before, after),
    authorizationVerified:
      before.authorizationVerified && after.authorizationVerified,
    ...compareQuantumBudgets(
      before.reports.map((r) => r.units),
      after.reports.map((r) => r.units),
      limits,
    ),
  };
}

function signedNativeTransaction(wire) {
  const tx = inspectReadiness(wire);
  if (tx.version !== 2 || !tx.mlDsa44 || !tx.signaturesVerified)
    throw Error("Expected a signed native ML-DSA-44 transaction.");
  return tx;
}

function checkTransactionId(tx, expected) {
  if (expected !== tx.transactionId)
    throw Error(
      "Signed transaction does not match the expected transaction ID.",
    );
}

// Take one private copy before hashing or decoding. File identity and signed
// message identity are different, even for two valid copies of the same order.
export function verifyQuantumSimulationInput(input, options) {
  const { format, expectedSha256, expectedTransactionId } = fields(options, [
    "format",
    "expectedSha256",
    "expectedTransactionId",
  ]);
  if (format !== "binary" && format !== "json")
    throw Error("Expected binary or json input format.");
  const hex = (s) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
  if (!hex(expectedSha256) || !hex(expectedTransactionId))
    throw Error(
      "Expected a SHA-256 digest and transaction ID in lowercase hex.",
    );
  let bytes;
  try {
    bytes = copyEvidence(input, format === "json" ? 512 * 1024 : 8192);
  } catch {
    throw Error("Expected bounded transaction file bytes.");
  }
  if (bytesToHex(sha256(bytes)) !== expectedSha256)
    throw Error("Transaction file does not match the expected digest.");
  const wire = format === "json" ? signedWireFromJson(bytes) : bytes;
  checkTransactionId(signedNativeTransaction(wire), expectedTransactionId);
  return wire;
}

export async function simulateQuantumBudget(input, options = {}) {
  const [limits, simulationOptions] = split(options, [
    "samples",
    "signal",
    "onProgress",
    "expectedTransactionId",
    "requireFeasibleSamples",
  ]);
  if (Object.hasOwn(simulationOptions, "requireFeasibleSamples")) {
    const strict = simulationOptions.requireFeasibleSamples;
    if (typeof strict !== "boolean")
      throw Error("Expected a boolean sample feasibility requirement.");
    delete simulationOptions.requireFeasibleSamples;
    if (strict) {
      const count = edgenetSampleCount(
        Object.hasOwn(simulationOptions, "samples")
          ? simulationOptions.samples
          : undefined,
      );
      if (Object.hasOwn(limits, "minSamples") && count < limits.minSamples)
        throw RangeError("Requested Edgenet samples cannot meet minSamples.");
      simulationOptions.samples = count;
    }
  }
  if (
    !(input instanceof Uint8Array) ||
    !ArrayBuffer.isView(input) ||
    input.length < 1 ||
    input.length > 8192
  )
    throw Error("Expected signed transaction bytes.");
  const wire = new Uint8Array(input);
  const tx = signedNativeTransaction(wire);
  // Keep the optional local pin out of the benchmark options.
  if ("expectedTransactionId" in simulationOptions) {
    checkTransactionId(tx, read(simulationOptions, "expectedTransactionId"));
    delete simulationOptions.expectedTransactionId;
  }
  const simulation = await benchmarkEdgenet(wire, simulationOptions);
  const units = simulation.attempts.map((a) => a.computeUnitsConsumed);
  // Never give a recommendation based on a biased subset of successful attempts.
  const complete =
    !simulation.failed &&
    units.every(
      (n) =>
        Number.isSafeInteger(n) &&
        n > 0 &&
        n <= 1_400_000 &&
        n <= (tx.config.computeUnitLimit ?? 1_400_000),
    );
  const budget = complete ? planQuantumBudget(units, limits) : null;
  return {
    transactionId: tx.transactionId,
    simulation,
    budget,
    executionVerified: false,
    finalityVerified: false,
    passes: budget?.passes ?? false,
    violations: budget?.violations ?? [
      "Every simulation must succeed and report a valid CU measurement.",
    ],
  };
}
