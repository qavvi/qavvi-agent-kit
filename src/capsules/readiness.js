// Read-only entry point. Live faucet rehearsals require a separate import.
import { inspectReadiness } from "./readiness-inspect.js";
export { inspectReadiness } from "./readiness-inspect.js";
export { benchmarkEdgenet } from "./readiness-simulate.js";
export {
  fetchReadinessExecution,
  verifyReadinessExecution,
  lookupEdgenetExecution,
  parseReadinessRecord,
  signedBytesFromRecord,
} from "./readiness-execution.js";

export function assessReadiness(wire, policy = {}) {
  if (
    !policy ||
    typeof policy !== "object" ||
    Array.isArray(policy) ||
    Object.keys(policy).some(
      (k) => !["minFreeBytes", "requireMlDsa44"].includes(k),
    )
  )
    throw Error("Unknown readiness policy.");
  const { minFreeBytes = 0, requireMlDsa44 = false } = policy;
  if (
    !Number.isSafeInteger(minFreeBytes) ||
    minFreeBytes < 0 ||
    minFreeBytes > 8192 ||
    typeof requireMlDsa44 !== "boolean"
  )
    throw Error("Invalid readiness policy.");
  const inspection = inspectReadiness(wire);
  const issues = [];
  if (!inspection.projection) issues.push("projection-unavailable");
  else if (!inspection.projection.fitsSizeLimit) issues.push("over-limit");
  else if (inspection.projection.remainingBytes < minFreeBytes)
    issues.push("insufficient-room");
  if (requireMlDsa44 && inspection.ed25519 !== 0)
    issues.push("ed25519-present");
  return {
    inspection,
    policy: { minFreeBytes, requireMlDsa44 },
    issues,
    passesPolicy: issues.length === 0,
  };
}

// Only carry a bounded transfer amount into the optional disposable rehearsal.
// Unknown programs, lookup accounts and complex payments are simulation-only.
export function rehearsalAmount(wire) {
  const tx = inspectReadiness(wire);
  const [ix] = tx.instructions;
  if (
    tx.version === 1 ||
    tx.signers.length !== 1 ||
    tx.lookupCount ||
    tx.accountKeys.length !== 3 ||
    tx.instructionCount !== 1 ||
    ix.programId !== "11111111111111111111111111111111" ||
    ix.accountIndices.length !== 2 ||
    ix.accountIndices[0] !== 0 ||
    ix.accountIndices[1] !== 1 ||
    !tx.writableAccountIndices.includes(1) ||
    ix.dataBytes !== 12
  )
    return null;
  const data = new DataView(
    Uint8Array.from(atob(ix.dataBase64), (c) => c.charCodeAt(0)).buffer,
  );
  const value = data.getBigUint64(4, true);
  return data.getUint32(0, true) === 2 &&
    value >= 1_000_000n &&
    value <= 10_000_000n
    ? Number(value)
    : null;
}
