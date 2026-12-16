import { getGpuModel, gpuId } from "../../shared/gpu-models.js";

// Deployment allowlist, reviewed 2026-12-16 UTC from separately verified public
// Intel/NVIDIA evidence. This is trust on first verification. The hashes lock
// the observed deployments, not a claim of an independent code audit.
const gateway = {
  os: "4597735f1a38ad8ec9f781356b88737fc052062deb7c9aaa4be89bf1b35643ca",
  compose: "c3044094e32352e601df9c3cf5ed9356b6f373f5e02b74585dc14392c6ac03ab",
};
const workerOS =
  "3bb7d262416f47db06855d7b7cf7d380538747206014b3c0adcddfef9b7c4ef2";
const qwenDeployment =
  "e4b83d924284eece9b972d8e18bd88dac4dd529031b00311ef5044eaa60ba8d9";
const glmDeployment =
  "d7871cce53c04f1ceae14ec277e2c33b83d275ce0ee8158bac3362113d67f19b";
const qwen38Deployment =
  "32e60a8437f1b78d3e1624020dabe28282308e6bdcdc2b4f60da681357db10fc";
const qwen38OS =
  "91fd5d69ccee3e5ea4f2aeb8c9b632c4358c4ecfc29ba1aa6fb1e402af209829";

// Only accept deployments explicitly reviewed for the exact route.
const deployments = new Map([
  [gpuId, [qwenDeployment, glmDeployment]],
  ["Qwen/Qwen3.6-35B-A3B-FP8", [qwenDeployment]],
  ["Qwen/Qwen3-VL-30B-A3B-Instruct", [qwenDeployment]],
  ["Qwen/Qwen3.8-27B", [qwenDeployment, qwen38Deployment]],
]);
// Bind both GLM workers to the same reviewed key before encryption.
const glmKey =
  "5a0210f2442c79355784f9de021985429561da5bacc3a4424b01ac52b7e0caff";

// See tests/fixtures/near-dec16-actions.json. Each later GLM or Qwen state
// expires exactly one superseded event under the measured manager's rules.
const workers = new Map([
  [
    glmDeployment,
    new Map([
      [
        "334ecb206312385459c02edf25c2931cbdc8fe28247565a6b71184dd965d473c",
        Date.parse("2026-12-16T06:04:02Z"),
      ],
      [
        "400dbeddb6c8d9119b3db5885e52084a670307ba8353fc00ede25277617410c4",
        Date.parse("2026-12-23T05:17:40Z"),
      ],
      [
        "0773d468038ad42388bd7c12403ae4babd2730f7b9dc603eaf029da30d9c1585",
        Date.parse("2026-12-23T05:22:13Z"),
      ],
      [
        "a8db99bc966b8e5f8a93a05cb82556e64dcd08e797957856e2cdac3ec71a780b",
        Date.parse("2026-12-23T06:02:57Z"),
      ],
      [
        "8663025f37137f984e5f17023ba6183ab8c66e2780bcaa598ab0072640f556eb",
        Date.parse("2026-12-23T06:02:58Z"),
      ],
      [
        "5d68d94339dba22f15f34c13ea363dd41da33a792a48a866781a0db796cf74f6",
        Date.parse("2026-12-23T06:03:46Z"),
      ],
    ]),
  ],
  [
    qwenDeployment,
    new Map([
      [
        "5ba2055f648f3952f84bb20cd11afc2a8dec47112db8da07044c7d605a1e1e50",
        Date.parse("2026-12-15T17:31:52Z"),
      ],
    ]),
  ],
  [
    qwen38Deployment,
    new Map([
      [
        "93debb066dc1aac3cc48187a9cff25a31662cc0f8c58b2485b969c20b2aa340a",
        Date.parse("2026-12-16T02:07:01Z"),
      ],
      [
        "8e2fb7bcb2a856c09648cafe8f9822e0dec00af7d0b0c2e2e99a5dae4418d762",
        Date.parse("2026-12-19T18:49:57Z"),
      ],
      [
        "93855793ec8fb83969b0eeaf176a410137599dc2e63e44bfa190e884aa4386fc",
        Date.parse("2026-12-19T18:56:12Z"),
      ],
      [
        "5031c044ec8a09f088f87d86812c823b25f244d0621b07d45eed3c44880dea08",
        Date.parse("2026-12-19T18:56:23Z"),
      ],
      [
        "966e22505e172614c712634207eec6d242f5f4541359c207fabccf5adb62843a",
        Date.parse("2026-12-19T18:56:55Z"),
      ],
      [
        "d39b25096769210536ead6ad222e5f84ab29909d703177231ad92065306de119",
        Date.parse("2026-12-23T02:05:19Z"),
      ],
      [
        "faf31f155c10dd007a994c1deb519481ba03d51292989231458bee9e3675b219",
        Date.parse("2026-12-23T02:05:46Z"),
      ],
      [
        "34ee16f3435eb92f637c59e5dfa11d03b386a256d3cd2a2f1a30036311b442cb",
        Date.parse("2026-12-23T02:05:50Z"),
      ],
    ]),
  ],
]);

// Offline exports may include the previous measured deployments. They
// never authorize a new request or a verification of the current route.
const archivedWorkers = new Map([
  [
    qwenDeployment,
    // Exact, ordered logs only. NEAR prunes superseded actions after seven
    // days. The last two hashes cover only the scheduled expiry of the
    // earlier Sage startup and staging event. Never strip actions at runtime.
    new Map([
      ["f5ca1cd5fc973583a22bec4afb39f79d7d6a25dde5955b8df295c13f4008c577", 0],
      [
        "f3b69a7ea1b31fa645b0aa5bb3a4082f1fc9175ace43ba9ca7146de253aead4a",
        Date.parse("2026-12-15T18:40:54Z"),
      ],
      [
        "d4d3e0caa72b974a37d19779e9c0c0291024d3a70ec07246de7c13d5290e31ad",
        Date.parse("2026-12-16T03:10:40Z"),
      ],
    ]),
  ],
  [
    glmDeployment,
    new Map([
      ["4af2129aa12dfe08881df5f9f4ddf13d7932261ba33782f87b2b2d247a0ef49e", 0],
    ]),
  ],
  [
    qwen38Deployment,
    // Reviewed 2026-12-15. See tests/fixtures/qwen38-actions.json and
    // docs/gpu-receipts.md for the exact log and scheduled expirations.
    new Map([
      ["1dd4e7ed9b4e3e25b7e8f30ae239bee50ad36f47ecc9f83f461d846c35f44fe1", 0],
      [
        "eaaacfc43932f2a61ca4ceb1a9992a712ff6360e9e2f4f44fbf1ba7236df7328",
        Date.parse("2026-12-15T22:40:38Z"),
      ],
      [
        "b8a04d3f87372d0fd4f04c08df27be21188e0c822f16d393ccf8e4ba33a84c2b",
        Date.parse("2026-12-15T23:22:29Z"),
      ],
      [
        "f399e4701d685eb836e8630ad82cbfc483d7a151d44a57e507224be6b33f1a41",
        Date.parse("2026-12-19T18:49:57Z"),
      ],
      [
        "07e0fabbf7d49c1bda01e45d260d90a2d3f28ca1e704ce800699e05146172056",
        Date.parse("2026-12-19T18:56:12Z"),
      ],
      [
        "a0d8392471f29cfaaee1dcad020cf0fdd9154811275d0d8c2ffbd77f7827704a",
        Date.parse("2026-12-19T18:56:23Z"),
      ],
    ]),
  ],
]);

export class EvidenceUnavailableError extends Error {
  constructor() {
    super("The hardware report is unavailable. No prompt was sent. Try again or choose another confidential model.");
  }
}

export class DeploymentChangedError extends Error {
  constructor() {
    super("NEAR AI’s deployment does not match the approved version. No prompt was sent.");
  }
}

// NVIDIA's signed token can briefly precede its own valid-from time on
// this device. Request one fresh verdict for the same public evidence in
// the next second. The SDK still enforces every signature, time and nonce.
// This callback never retries an inference, a charge or a failed pin check.
/**
 * @param {import("@nearai/inference-sdk").GpuEvidenceVerifier} verify
 * @param {AbortSignal} [signal]
 */
export function verifyGpuEvidence(verify, signal) {
  return async (payload) => {
    signal?.throwIfAborted();
    try {
      await verify(payload);
    } catch (error) {
      if (
        error?.failure?.code !== "gpu.jwt_verification_failed" ||
        error.failure.details?.reason !== "not_yet_valid"
      ) throw error;
      signal?.throwIfAborted();
      await new Promise((resolve) => setTimeout(resolve, 1100 - Date.now() % 1000));
      signal?.throwIfAborted();
      await verify(payload);
    }
  };
}

// All reports for a route must share its key. Reject incomplete
// evidence even if one individual report would pass all checks by itself.
export function checkWorkerSet(models, id = gpuId) {
  const policy = getGpuModel(id);
  const expected = new Set(deployments.get(id));
  if (!policy || policy.workerCount !== expected.size)
    throw Error("Unknown worker set.");
  if (id === gpuId && models[0]?.signingPublicKey !== glmKey)
    throw new DeploymentChangedError();
  requireWorkers(models, expected);
}

function requireWorkers(models, expected) {
  const key = models[0]?.signingPublicKey;
  if (
    !key ||
    models.length !== expected.size ||
    !models.every(
      (m) =>
        m.signingPublicKey === key &&
        expected.delete(m.deployment.runtimeMeasurements.composeHash),
    )
  ) {
    throw new DeploymentChangedError();
  }
}

// Imported reports select one generation of measurements for the
// entire receipt. The SDK validates the quoted action digest and we
// recompute it from the full log before any report can be trusted.
export function archivedReceipt(attestations) {
  return attestations.every((report) => {
    const hash = report.composeManagerAttestation.actionsHash
      .replace(/^0x/i, "").toLowerCase();
    return Array.from(archivedWorkers.values()).some((logs) => logs.has(hash));
  });
}

export function checkReceiptWorkerSet(models, id, archived) {
  if (archived && id === gpuId)
    return requireWorkers(models, new Set(deployments.get(id)));
  checkWorkerSet(models, id);
}

// Match NEAR's quoted actions_hash encoding. Object field order can vary in
// transit. The chronological order of deployment actions remains significant.
export function encodeActions(actions) {
  return (
    "[" +
    actions
      .map((action) => {
        const keys = Object.keys(action);
        if (keys.some((k) => !/^[a-zA-Z0-9_]+$/.test(k)))
          throw Error("Unknown action field.");
        return (
          "{" +
          keys
            .sort()
            .map((k) => JSON.stringify(k) + ":" + JSON.stringify(action[k]))
            .join(",") +
          "}"
        );
      })
      .join(",") +
    "]"
  );
}

// The SDK validates quote freshness, key binding and log integrity. Pin the
// measured launcher AND deployment actions as those can change independently.
export async function checkPins(d, kind, id = gpuId) {
  const { osImageHash, composeHash } = d.runtimeMeasurements;
  if (
    kind === "gateway" &&
    !d.composeManager &&
    osImageHash === gateway.os &&
    composeHash === gateway.compose
  )
    return;
  if (kind === "model")
    return checkModelPins(d, deployments.get(id), workers);
  throw new DeploymentChangedError();
}

export function checkReceiptPins(d, id, archived) {
  return checkModelPins(d, deployments.get(id), archived ? archivedWorkers : workers);
}

async function checkModelPins(d, allowed, pins) {
  const { osImageHash, composeHash } = d.runtimeMeasurements;
  const manager = d.composeManager;
  const os = composeHash === qwen38Deployment ? qwen38OS : workerOS;
  if (
    osImageHash === os &&
    allowed?.includes(composeHash) &&
    manager?.tcbStatus === "UpToDate" &&
    manager.runtimeMeasurements?.osImageHash === os &&
    manager.runtimeMeasurements?.composeHash === composeHash &&
    Array.isArray(manager.actions)
  ) {
    const bytes = new TextEncoder().encode(encodeActions(manager.actions));
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    const hex = Array.from(digest, (v) => v.toString(16).padStart(2, "0")).join(
      "",
    );
    const validFrom = pins.get(composeHash)?.get(hex);
    if (validFrom !== undefined && Date.now() >= validFrom) return;
  }
  throw new DeploymentChangedError();
}
