import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { gpuModels } from "../review/shared/gpu-models.js";
import { checkNearPq } from "../scripts/check-near-pq.mjs";

const hybrid = "ml-dsa-65";
const rejected = {
  error: {
    type: "bad_request",
    message: "Invalid signing algorithm. Must be 'ed25519' or 'ecdsa'",
  },
};

function fixture({ searchParams: q }) {
  const model = gpuModels.find(({ id }) => id === q.get("model"));
  const algorithm = q.get("signing_algo");
  const pq = algorithm === hybrid;
  const key = "ab".repeat(pq ? 1952 : 32);
  return {
    model_attestations: Array.from({ length: model.workerCount }, (_, n) => ({
      model_name: model.id,
      request_nonce: q.get("nonce"),
      signing_algo: algorithm,
      key_mode: "ephemeral",
      signing_public_key: key,
      signing_address: pq ? createHash("sha512").update(key, "hex").digest("hex") : key,
      ...(pq ? { encryption_public_key: "cd".repeat(1216) } : {}),
      intel_quote: "aa" + n + n,
      nvidia_payload: "unverified",
    })),
  };
}

test("only fresh public GET challenges are sent to each configured Moss model", async () => {
  const requests = [];
  const result = await checkNearPq(async (url, options) => {
    requests.push([url, options]);
    return Response.json(fixture(url));
  });
  assert.equal(requests.length, 2 * gpuModels.length);
  const nonces = new Set();
  for (const [index, [url, options]] of requests.entries()) {
    assert.equal(url.origin + url.pathname, "https://cloud-api.near.ai/v1/attestation/report");
    assert.equal(url.username + url.password + url.hash, "");
    const nonce = url.searchParams.get("nonce");
    assert.match(nonce, /^[a-f0-9]{64}$/);
    nonces.add(nonce);
    assert.equal(url.searchParams.size, 6);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      model: gpuModels[Math.floor(index / 2)].id,
      signing_algo: index % 2 ? hybrid : "ed25519",
      key_mode: "ephemeral",
      provider: "near",
      include_tls_fingerprint: "false",
      nonce,
    });
    assert.equal(options.method, "GET");
    assert.equal(options.body, undefined);
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    assert.ok(options.signal instanceof AbortSignal);
    assert.deepEqual(options.headers, { accept: "application/json", "x-no-aliasing": "true" });
  }
  assert.equal(nonces.size, 2 * gpuModels.length);
  assert.equal(result.attestationVerified, false);
  assert.equal(result.inferenceAttempted, false);
  assert.equal(result.models.length, gpuModels.length);
  assert.ok(result.models.every((row) => row.comparison === "candidate-unverified"));
  const json = JSON.stringify(result);
  assert.ok([...nonces].every((nonce) => !json.includes(nonce)));
  assert.doesNotMatch(json, /intel_quote|nvidia_payload|public_key|signing_address/);
});

test("explicit direct and nested algorithm rejections require a matching control", async () => {
  const failure = {
    error: {
      type: "provider_error",
      message: "Backend index 1: HTTP 400 Bad Request: " + JSON.stringify(rejected),
    },
  };
  const result = await checkNearPq(async (url) => {
    const model = url.searchParams.get("model");
    if (url.searchParams.get("signing_algo") === "ed25519") {
      if (model === gpuModels[2].id) return new Response(null, { status: 429 });
      return Response.json(fixture(url));
    }
    return model === gpuModels[0].id
      ? Response.json(rejected, { status: 400 })
      : Response.json(failure, { status: 503 });
  });
  const [direct, wrapped, missing] = result.models;
  assert.equal(direct.comparison, "profile-rejected");
  assert.equal(wrapped.comparison, "profile-rejected");
  assert.equal(missing.comparison, "inconclusive");
  assert.equal(missing.ed25519.observation, "transient-error");
  assert.equal(wrapped[hybrid].status, 503);
});

test("downgrades, partial reports and mismatched fields never become candidates", async () => {
  for (const change of [
    (rows) => rows.pop(),
    (rows) => {
      rows[1] = rows[0];
    },
    (rows) => {
      rows[0].request_nonce = "stale";
    },
    (rows) => {
      rows[0].model_name = "another-model";
    },
    (rows) => {
      rows[0].signing_algo = "ed25519";
    },
    (rows) => {
      delete rows[0].key_mode;
    },
    (rows) => {
      delete rows[0].encryption_public_key;
    },
    (rows) => {
      rows[0].signing_public_key = "00";
    },
    (rows) => {
      rows[0].signing_address = "ff".repeat(64);
    },
  ]) {
    const { models } = await checkNearPq(async (url) => {
      const data = fixture(url);
      if (url.searchParams.get("signing_algo") === hybrid) change(data.model_attestations);
      return Response.json(data);
    });
    assert.ok(models.every((row) => row.comparison === "inconclusive"));
  }
});

test("no retries or raw output on outages, unexpected JSON or oversized responses", async () => {
  let attempts = 0;
  const result = await checkNearPq(async (url) => {
    if (url.searchParams.get("signing_algo") !== hybrid) return Response.json(fixture(url));
    switch (++attempts) {
      case 1:
        return Response.json({ error: { message: "sensitive" } }, { status: 503 });
      case 2:
        throw Error("sensitive");
      case 3:
        return Response.json({ sensitive: true });
      case 4:
        return Response.json({ ...fixture(url), padding: "x".repeat(3_500_000) });
      default:
        return new Response("sensitive", { status: 400 });
    }
  });
  assert.equal(attempts, gpuModels.length);
  assert.ok(result.models.every((row) => row.comparison === "inconclusive"));
  assert.equal(result.models[0][hybrid].observation, "transient-error");
  assert.equal(result.models[1][hybrid].observation, "request-failed");
  assert.doesNotMatch(JSON.stringify(result), /sensitive|padding/);
});

test("the CLI rejects extra arguments without echoing them", () => {
  const script = fileURLToPath(new URL("../scripts/check-near-pq.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [script, "--chat", "sensitive"], {
    encoding: "utf8",
    timeout: 3000,
  });
  assert.equal(run.status, 2);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr.trim(), "Usage: npm run private:check-near-pq");
});
