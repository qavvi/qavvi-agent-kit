import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, readdir, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { sealRequest, openResponse, verifyManifest, verifyEvidence } from "../shared/sealed.js";
import { createInferenceWorker, inferenceReportData, model } from "../src/inference/worker.js";
import { createInferenceServer } from "../src/inference/server.js";
import { artifacts, prepareModel } from "../src/inference/artifacts.js";

const id = () => randomBytes(32).toString("hex");
const transcript = {
  messages: [
    { role: "user", content: "Remember a two-word phrase for me. The phrase is sparkling fern." },
    { role: "assistant", content: "Of course." },
    { role: "user", content: "What was the phrase? Say it with no other words." },
  ],
  max_tokens: 64,
};

async function fixture(t, { realSocket, status = 200, invalid = false } = {}) {
  const calls = [];
  const dir = await mkdtemp("/tmp/qavvi-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socketPath = realSocket || dir + "/model.sock";
  if (!realSocket) {
    const llama = createServer(async (req, res) => {
      res.setHeader("content-type", "application/json");
      if (req.url === "/health") {
        res.statusCode = status;
        return res.end('{"status":"ok"}');
      }
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers.authorization, undefined);
      let body = "";
      for await (const chunk of req) body += chunk.toString();
      calls.push(JSON.parse(body));
      res.end(JSON.stringify({
        model: invalid ? "substituted-model" : model,
        choices: [{ index: 0, message: { role: "assistant", content: "sparkling fern" }, finish_reason: "stop" }],
        unsent: "private diagnostics",
      }));
    });
    await once(llama.listen(socketPath), "listening");
    t.after(() => llama.close());
  }
  // This is deliberately a quote stub, never a way to assert real hardware.
  const attest = async report => report;
  const worker = await createInferenceWorker({ attest, socketPath });
  const token = id();
  const hash = createHash("sha256").update(token).digest("hex");
  const server = createInferenceServer(worker, hash);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close());
  function post(path, value, bearer = token) {
    return fetch("http://127.0.0.1:" + server.address().port + path, {
      method: "POST", body: JSON.stringify(value),
      headers: { "content-type": "application/json", authorization: "Bearer " + bearer },
    });
  }
  async function seal(payload = transcript) {
    const nonce = id();
    const result = await post("/inference/attest", { nonce });
    assert.equal(result.status, 200);
    const { manifest: m, attestation } = await result.json();
    assert.equal(m.model, "qwen3-0.6b");
    assert.equal(m.mode, "private-worker");
    assert.equal(attestation.nonce, nonce);
    const expected = createHash("sha512").update(JSON.stringify([
      "qavvi-inference-tdx-v1", nonce, m.version, m.mode, m.model, m.issuedAt,
      m.expiresAt, m.fingerprint, m.signingKey, m.kemKey, m.signature,
    ])).digest();
    assert.deepEqual(Buffer.from(attestation.quote, "base64"), expected);
    assert.notDeepEqual(inferenceReportData(m, id()), expected);
    assert.notDeepEqual(inferenceReportData({ ...m, kemKey: id() }, nonce), expected);
    assert.notDeepEqual(inferenceReportData({ ...m, model: "other" }, nonce), expected);
    await verifyManifest(m, worker.fingerprint);
    const { request, session } = await sealRequest(m, worker.fingerprint, payload);
    return { envelope: { manifest: m, request }, session };
  }
  return { worker, calls, post, seal };
}

async function roundTrip(t, realSocket) {
  const { post, worker, calls, seal } = await fixture(t, { realSocket });
  const { envelope, session } = await seal();
  assert.doesNotMatch(JSON.stringify(envelope), /sparkling fern/);
  const response = await post("/inference/chat", envelope);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const reply = await response.json();
  assert.doesNotMatch(JSON.stringify(reply), /sparkling fern|private diagnostics/);
  const { payload, evidence } = await openResponse(session, reply);
  assert.equal(payload.model, model);
  assert.match(payload.choices[0].message.content, /sparkling fern/i);
  assert.equal(await verifyEvidence(evidence, worker.fingerprint), true);
  await assert.rejects(verifyEvidence(evidence, id()));
  assert.doesNotMatch(JSON.stringify(evidence), /sparkling fern|private diagnostics/);
  assert.equal((await post("/inference/chat", envelope)).status, 400);
  if (!realSocket) {
    assert.deepEqual(calls, [{ ...transcript, cache_prompt: false, stream: false, model }]);
    assert.equal(payload.unsent, undefined);
  }
}

test("sealed CPU worker sends full context only over the guest socket, signs one response and rejects replay",
  t => roundTrip(t));
test("real Qwen CPU inference via a test socket, test-only quote stub",
  { skip: !process.env.QAVVI_TEST_LLAMA_SOCKET },
  t => roundTrip(t, process.env.QAVVI_TEST_LLAMA_SOCKET));

test("inference service requires a private bearer, a clean challenge and an authenticated envelope", async t => {
  const { post, calls, seal, worker } = await fixture(t);
  assert.equal((await post("/inference/attest", { nonce: id() }, id())).status, 401);
  assert.equal((await post("/inference/attest", { nonce: "bad" })).status, 503);
  assert.equal((await post("/inference/attest", { nonce: id(), key: "other" })).status, 503);
  assert.equal((await post("/inference/chat", { messages: transcript.messages })).status, 400);
  assert.equal((await post("/inference/chat", { long: "x".repeat(114688) })).status, 413);
  assert.equal((await post("/capsules/attest", { nonce: id() })).status, 404);
  assert.equal((await post("/inference/enroll", { nonce: id() })).status, 404);
  const { envelope } = await seal();
  const manifest = { ...envelope.manifest, model: "qavvi/solana-tdx-wallet-v1" };
  await assert.rejects(worker.chat({ ...envelope, manifest }));
  await assert.rejects(worker.chat({ ...envelope, extra: "tampering" }));
  envelope.request.ciphertext = "A" + envelope.request.ciphertext.slice(2);
  assert.equal((await post("/inference/chat", envelope)).status, 400);
  assert.equal(calls.length, 0);
});

test("malformed, redirected or oversized model inputs never reach llama.cpp", async t => {
  const { seal, calls, worker } = await fixture(t);
  for (const input of [
    { ...transcript, model: "another" }, { ...transcript, tools: [] },
    { ...transcript, max_tokens: 513 }, { ...transcript, max_tokens: 0 },
    { ...transcript, messages: [{ role: "user", content: "x".repeat(12001) }] },
    { ...transcript, messages: [{ role: "system", content: "only" }] },
  ]) {
    const { envelope } = await seal(input);
    await assert.rejects(worker.chat(envelope));
  }
  assert.equal(calls.length, 0);
});

test("unavailable CPU causes no attestation or inference", async t => {
  const { post, calls } = await fixture(t, { status: 503 });
  assert.equal((await post("/inference/attest", { nonce: id() })).status, 503);
  assert.equal(calls.length, 0);
});

test("worker blocks model substitution without retrying and burns the session", async t => {
  const { post, seal, calls } = await fixture(t, { invalid: true });
  const { envelope } = await seal();
  for (let i = 0; i < 2; i++) {
    const denied = await post("/inference/chat", envelope);
    assert.equal(denied.status, 400);
    assert.doesNotMatch(await denied.text(), /sparkling fern|diagnostics|substituted/);
  }
  assert.equal(calls.length, 1);
});

test("the model container has no network or Dstack access and rechecks both public artifact digests", async () => {
  const compose = await readFile(new URL("../deploy/inference-tdx/compose.yml.in", import.meta.url), "utf8");
  const modelConfig = compose.split("\n  inference:\n")[1].split("\nvolumes:")[0];
  assert.match(modelConfig, /network_mode: none/);
  assert.doesNotMatch(modelConfig, /dstack|QAVVI_TDX|ports:/);
  assert.match(modelConfig, /--host \/run\/inference\/model.sock/);
  for (const { file, sha } of artifacts) assert.ok(modelConfig.includes(sha + "  " + file));
});

test("a corrupt runtime download never becomes executable", async t => {
  const dir = await mkdtemp("/tmp/qavvi-download-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => new Response("bad bytes"));
  await assert.rejects(prepareModel(dir), /Could not verify/);
  assert.deepEqual(await readdir(dir), []);
});

test("failed downloads remove stale and newly opened partial files before a retry", async t => {
  const dir = await mkdtemp("/tmp/qavvi-download-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const partial = dir + "/" + artifacts[0].file + ".partial";
  await writeFile(partial, "interrupted boot", { mode: 0o400 });
  const observed = [];
  t.mock.method(globalThis, "fetch", async () => {
    // The partial file must already be open even for an immediate failure.
    const file = await stat(partial);
    observed.push([file.size, file.mode & 0o777]);
    if (observed.length === 1) throw Error("Connection failed");
    return new Response("truncated");
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    await assert.rejects(prepareModel(dir), /Could not verify/);
    assert.deepEqual(await readdir(dir), []);
  }
  assert.deepEqual(observed, [[0, 0o400], [0, 0o400]]);
});

test("enrollment mode exposes no model or wallet routes and cannot issue arbitrary reports", async t => {
  const token = id();
  assert.throws(() => createInferenceServer(null, "unconfigured"));
  const hash = createHash("sha256").update(token).digest("hex");
  const server = createInferenceServer(null, hash);
  await once(server.listen(0, "127.0.0.1"), "listening");
  t.after(() => server.close());
  const call = (path, value) => fetch("http://127.0.0.1:" + server.address().port + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + token },
    body: JSON.stringify(value),
  });
  for (const path of ["/inference/attest", "/inference/chat", "/capsules/enroll", "/capsules/review"])
    assert.equal((await call(path, { nonce: id() })).status, 404);
  assert.equal((await call("/inference/enroll", { report_data: id() })).status, 400);
  assert.equal((await call("/inference/enroll", { nonce: id() })).status, 503);
});

test("one-use manifests cannot be swapped between requests or survive a worker restart", async t => {
  const { seal, calls, worker } = await fixture(t);
  const first = (await seal()).envelope;
  const second = (await seal()).envelope;
  assert.notEqual(first.manifest.kemKey, second.manifest.kemKey);
  await assert.rejects(worker.chat({ ...first, request: second.request }));
  const other = await createInferenceWorker({ attest: async data => data });
  try {
    assert.notEqual(worker.fingerprint, other.fingerprint);
    await assert.rejects(other.chat(first));
    worker.close();
    await assert.rejects(worker.chat(second));
  } finally {
    other.close();
  }
  assert.equal(calls.length, 0);
});
