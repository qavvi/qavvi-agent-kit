import { getGpuModel, gpuId } from "../../shared/gpu-models.js";

// Deployment allowlist, captured 2026-12-14 from separately verified public
// Intel/NVIDIA evidence. This is trust on first verification. The hashes lock
// the observed deployments, not a claim of an independent code audit.
const gateway = {
  os: "4597735f1a38ad8ec9f781356b88737fc052062deb7c9aaa4be89bf1b35643ca",
  compose: "78550088315dbca12dcdf43d205b60ed74edadf548d58818680b5d463b05168e",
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
const workers = new Map([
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

// All reports for a route must share its key. Reject incomplete
// evidence even if one individual report would pass all checks by itself.
export function checkWorkerSet(models, id = gpuId) {
  const policy = getGpuModel(id);
  const expected = new Set(deployments.get(id));
  if (!policy || policy.workerCount !== expected.size)
    throw Error("Unknown worker set.");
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
    throw Error("Incomplete NEAR AI hardware evidence.");
  }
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
  const manager = d.composeManager;
  const os = composeHash === qwen38Deployment ? qwen38OS : workerOS;
  if (
    kind === "model" &&
    osImageHash === os &&
    deployments.get(id)?.includes(composeHash) &&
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
    const validFrom = workers.get(composeHash)?.get(hex);
    if (validFrom !== undefined && Date.now() >= validFrom) return;
  }
  throw Error("Unknown NEAR AI deployment.");
}
