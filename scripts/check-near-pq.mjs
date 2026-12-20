import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { gpuModels } from "../review/shared/gpu-models.js";

const endpoint = "https://cloud-api.near.ai/v1/attestation/report";
const hybrid = "ml-dsa-65";
const control = "ed25519";

async function readReport(response) {
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) {
    await response.body?.cancel();
    return null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 3_500_000) return null;
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
}

// NEAR can wrap a model's explicit HTTP 400 in a gateway 503. A generic
// service failure, including a message that merely names a profile, is ambiguous.
function rejectsAlgorithm(status, error) {
  if (status === 503 && error?.type === "provider_error") {
    const marker = "HTTP 400 Bad Request: ";
    if (typeof error.message !== "string") return false;
    const start = error.message.indexOf(marker);
    if (start === -1) return false;
    error = JSON.parse(error.message.slice(start + marker.length)).error;
  } else if (status !== 400) {
    return false;
  }
  return (
    error?.code === "unsupported_signing_algorithm" ||
    (error?.type === "bad_request" &&
      error.message === "Invalid signing algorithm. Must be 'ed25519' or 'ecdsa'")
  );
}

// Observe the requested profile's wire fields only. This cannot authenticate
// the nonce, the enclave, its keys or a serving deployment.
function matches(report, model, algorithm, nonce) {
  if (
    report?.model_name !== model ||
    report.request_nonce !== nonce ||
    report.key_mode !== "ephemeral" ||
    report.signing_algo !== algorithm ||
    typeof report.intel_quote !== "string" ||
    !report.intel_quote ||
    typeof report.nvidia_payload !== "string" ||
    !report.nvidia_payload ||
    typeof report.signing_public_key !== "string"
  )
    return false;
  const key = report.signing_public_key;
  if (algorithm === control) return /^[a-f0-9]{64}$/.test(key) && report.signing_address === key;
  // The profile carries a 1952-byte ML-DSA-65 key and a 1216-byte X-Wing key.
  return (
    /^[a-f0-9]{3904}$/.test(key) &&
    typeof report.encryption_public_key === "string" &&
    /^[a-f0-9]{2432}$/.test(report.encryption_public_key) &&
    report.signing_address === createHash("sha512").update(key, "hex").digest("hex")
  );
}

async function observe(request, { id, workerCount }, algorithm) {
  const nonce = randomBytes(32).toString("hex");
  const url = new URL(endpoint);
  url.search = new URLSearchParams({
    model: id,
    provider: "near",
    signing_algo: algorithm,
    key_mode: "ephemeral",
    include_tls_fingerprint: "false",
    nonce,
  });
  let response;
  try {
    response = await request(url, {
      method: "GET",
      headers: { accept: "application/json", "x-no-aliasing": "true" },
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    return { status: null, observation: "request-failed" };
  }

  const { status } = response;
  const transient = status === 408 || status === 429 || status >= 500;
  try {
    const report = await readReport(response);
    if (rejectsAlgorithm(status, report?.error))
      return { status, observation: "algorithm-rejected" };
    if (status === 200 && !report?.error) {
      const rows = report?.model_attestations;
      if (
        Array.isArray(rows) &&
        rows.length === workerCount &&
        rows.every((row) => matches(row, id, algorithm, nonce)) &&
        new Set(rows.map((row) => row.intel_quote)).size === workerCount
      )
        return { status, observation: "matching-fields" };
    }
  } catch {
    // Do not print untrusted provider bodies, headers or exception messages.
  }
  return { status, observation: transient ? "transient-error" : "unexpected-response" };
}

export async function checkNearPq(request = fetch) {
  const models = [];
  for (const model of gpuModels) {
    const baseline = await observe(request, model, control);
    const pq = await observe(request, model, hybrid);
    let comparison = "inconclusive";
    if (baseline.observation === "matching-fields") {
      if (pq.observation === "algorithm-rejected") comparison = "profile-rejected";
      if (pq.observation === "matching-fields") comparison = "candidate-unverified";
    }
    models.push({ model: model.id, [control]: baseline, [hybrid]: pq, comparison });
  }
  return {
    checkedAt: new Date().toISOString(),
    endpoint,
    keyMode: "ephemeral",
    attestationVerified: false,
    inferenceAttempted: false,
    models,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 2) {
    console.error("Usage: npm run private:check-near-pq");
    process.exitCode = 2;
  } else {
    const result = await checkNearPq();
    console.log(JSON.stringify(result, null, 2));
    if (result.models.some((m) => m.comparison === "inconclusive")) process.exitCode = 1;
  }
}
