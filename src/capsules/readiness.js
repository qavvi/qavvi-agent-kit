// Read-only entry point. Live faucet rehearsals require a separate import.
import { inspectReadiness } from "./readiness-inspect.js";
import { matchedSolSenderScheme, transferPin } from "./readiness-execution.js";
import { address } from "./wire.js";
import { planSignerBudget } from "./benchmark.js";
export { inspectReadiness } from "./readiness-inspect.js";
export { benchmarkEdgenet } from "./readiness-simulate.js";
export {
  fetchReadinessExecution,
  verifyReadinessExecution,
  verifyReadinessTransferBudget,
  verifyReadinessTransferPair,
  lookupEdgenetExecution,
  parseReadinessRecord,
  signedBytesFromRecord,
} from "./readiness-execution.js";

function projectSigners(tx, plan) {
  if (
    !Array.isArray(plan) ||
    plan.length !== tx.signers.length ||
    Reflect.ownKeys(plan).length !== plan.length + 1
  )
    throw Error("Expected one signer plan entry per signed position.");
  const schemes = tx.signers.map(({ scheme }, i) => {
    // Read only explicit entries. Each existing ML signer must stay ML.
    const entry = Object.getOwnPropertyDescriptor(plan, i);
    const value = entry?.value;
    if (value !== "ML-DSA-44" && !(value === "Ed25519" && scheme === value))
      throw Error("Invalid signer plan or signature scheme downgrade.");
    return value;
  });
  const mlDsa44 = schemes.filter((s) => s === "ML-DSA-44").length;
  const ed25519 = schemes.length - mlDsa44;
  // Use the v2 projection, including its unresolved-layout restriction.
  const projection =
    tx.projection &&
    planSignerBudget({
      messageBytes: tx.projection.messageBytes,
      mlDsa44,
      ed25519,
    });
  return { schemes, feePayerScheme: schemes[0], mlDsa44, ed25519, projection };
}

export function assessReadiness(wire, policy = {}) {
  if (
    !policy ||
    typeof policy !== "object" ||
    Array.isArray(policy) ||
    Object.keys(policy).some(
      (key) =>
        ![
          "minFreeBytes",
          "requireMlDsa44",
          "requireMlDsa44Payer",
          "requireMlDsa44Sender",
          "expectedTransactionId",
          "expectedFeePayer",
          "expectedSolTransfer",
          "signerPlan",
        ].includes(key),
    )
  )
    throw Error("Unknown readiness policy.");
  // Capture pins before reading other policy values. An explicitly
  // missing pin (e.g. an unset environment variable) must not disable it.
  const expectedSolTransfer = transferPin(policy);
  let requireMlDsa44Sender;
  if ("requireMlDsa44Sender" in policy) {
    const flag = Object.getOwnPropertyDescriptor(policy, "requireMlDsa44Sender");
    if (!flag?.enumerable || !Object.hasOwn(flag, "value") || typeof flag.value !== "boolean")
      throw Error("Invalid readiness policy.");
    requireMlDsa44Sender = flag.value;
    if (requireMlDsa44Sender && !expectedSolTransfer)
      throw Error("The SOL sender requirement needs an expected SOL transfer.");
  }
  const idPinned = "expectedTransactionId" in policy;
  const expectedId = Object.getOwnPropertyDescriptor(
    policy,
    "expectedTransactionId",
  );
  const expectedFeePayer =
    "expectedFeePayer" in policy
      ? address(
          Object.getOwnPropertyDescriptor(policy, "expectedFeePayer")?.value,
        )
      : undefined;
  const {
    minFreeBytes = 0,
    requireMlDsa44 = false,
    requireMlDsa44Payer,
    signerPlan,
  } = policy;
  if (
    !Number.isSafeInteger(minFreeBytes) ||
    minFreeBytes < 0 ||
    minFreeBytes > 8192 ||
    typeof requireMlDsa44 !== "boolean" ||
    (requireMlDsa44Payer !== undefined &&
      typeof requireMlDsa44Payer !== "boolean")
  )
    throw Error("Invalid readiness policy.");
  const inspection = inspectReadiness(wire);
  if (idPinned && expectedId?.value !== inspection.transactionId)
    throw Error(
      "Signed transaction does not match the expected transaction ID.",
    );
  if (
    expectedFeePayer !== undefined &&
    inspection.feePayer !== expectedFeePayer
  )
    throw Error("Signed transaction does not match the expected fee payer.");
  const solSenderScheme =
    expectedSolTransfer && matchedSolSenderScheme(inspection, expectedSolTransfer);
  if (expectedSolTransfer && !solSenderScheme)
    throw Error("Signed transaction does not match the expected SOL transfer.");
  const issues = [];
  if (!inspection.projection) issues.push("projection-unavailable");
  else if (!inspection.projection.fitsSizeLimit) issues.push("over-limit");
  else if (inspection.projection.remainingBytes < minFreeBytes)
    issues.push("insufficient-room");
  if (requireMlDsa44) {
    if (inspection.ed25519 !== 0) issues.push("ed25519-present");
  } else {
    if (requireMlDsa44Payer && inspection.feePayerScheme !== "ML-DSA-44")
      issues.push("payer-not-ml");
    if (requireMlDsa44Sender && solSenderScheme !== "ML-DSA-44")
      issues.push("sender-not-ml");
  }
  const result = {
    inspection,
    policy: { minFreeBytes, requireMlDsa44 },
    issues,
    passesPolicy: issues.length === 0,
  };
  if (requireMlDsa44Payer !== undefined)
    result.policy.requireMlDsa44Payer = requireMlDsa44Payer;
  if (requireMlDsa44Sender !== undefined)
    result.policy.requireMlDsa44Sender = requireMlDsa44Sender;
  if (idPinned) result.policy.expectedTransactionId = inspection.transactionId;
  if (expectedFeePayer !== undefined)
    result.policy.expectedFeePayer = expectedFeePayer;
  if (expectedSolTransfer) {
    result.policy.expectedSolTransfer = expectedSolTransfer;
    result.solSenderScheme = solSenderScheme;
  }
  // A planned signer never satisfies a signature or full-size requirement.
  if (signerPlan !== undefined) {
    const { schemes, ...estimate } = projectSigners(inspection, signerPlan);
    result.policy.signerPlan = schemes;
    result.signerPlan = estimate;
  }
  return result;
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
