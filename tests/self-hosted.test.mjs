import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLocalWorker } from "../examples/self-hosted/worker.mjs";
import { runSealed } from "../src/sealed-client.mjs";
import {
  createWorker,
  makeManifest,
  sealRequest,
  openResponse,
  verifyEvidence,
} from "../src/sealed.mjs";

const seed = new Uint8Array(32).fill(35);
const model = "qwen3-0.6b";
const messages = [
  { role: "user", content: "Test prompt with ada@example.org" },
];
const result = {
  model,
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "Model answered privately" },
      finish_reason: "stop",
    },
  ],
};
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
async function close(server) {
  if (!server.listening) return;
  server.close();
  server.closeAllConnections();
  await once(server, "close");
}
async function fixture(
  t,
  onRequest = (_req, res) =>
    res.end(JSON.stringify({ ...result, other: "internal details" })),
) {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-self-hosted-"));
  const requests = [];
  const llama = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push({
      url: req.url,
      headers: req.headers,
      body: JSON.parse(text),
    });
    res.setHeader("Content-Type", "application/json");
    onRequest(req, res);
  });
  const llamaPort = await listen(llama);
  const servers = [];
  t.after(async () => {
    await Promise.all(servers.map(close));
    await close(llama);
    await rm(dir, { recursive: true, force: true });
  });
  async function restart() {
    for (const server of servers) await close(server);
    const { server, fingerprint } = await createLocalWorker({
      seed,
      model,
      llamaPort,
      replayFile: join(dir, "worker.sqlite"),
    });
    servers.push(server);
    const port = await listen(server);
    const baseURL = "http://127.0.0.1:" + port + "/api/sealed/v1";
    const client = {
      messages,
      mode: "self-hosted",
      model,
      pin: fingerprint,
      baseURL,
    };
    async function manifest() {
      return (await fetch(baseURL + "/manifest")).json();
    }
    async function prepare(payload = { messages }, m) {
      const manifestValue = m ?? (await manifest());
      const { request, session } = await sealRequest(
        manifestValue,
        fingerprint,
        payload,
      );
      return { session, wire: { manifest: manifestValue, request } };
    }
    const post = (body, headers = {}) =>
      fetch(baseURL + "/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      });
    return { baseURL, client, manifest, post, prepare };
  }
  return { requests, restart, ...(await restart()) };
}

test("the kit verifies local model replies, excludes private content from evidence and uses only loopback", async (t) => {
  const { requests, client } = await fixture(t);
  const { payload, evidence } = await runSealed({ ...client, max_tokens: 64 });
  assert.deepEqual(payload, result);
  assert.equal(evidence.receipt.mode, "self-hosted");
  assert.equal(await verifyEvidence(evidence, client.pin), true);
  const record = JSON.stringify(evidence);
  assert.ok(!record.includes("ada@example.org"));
  assert.ok(!record.includes("Model answered privately"));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/v1/chat/completions");
  assert.deepEqual(requests[0].body, {
    model,
    messages,
    max_tokens: 64,
    stream: false,
  });
  assert.equal(requests[0].headers.authorization, undefined);
});

test("tampered requests never execute, and duplicate claims survive a worker restart", async (t) => {
  const { requests, restart, prepare, post } = await fixture(t);
  const { session, wire } = await prepare();
  const modified = {
    ...wire,
    request: {
      ...wire.request,
      ciphertext: wire.request.ciphertext.substring(1),
    },
  };
  assert.equal((await post(modified)).status, 400);
  assert.equal(requests.length, 0);
  const pair = await Promise.all([post(wire), post(wire)]);
  assert.deepEqual(pair.map((x) => x.status).sort(), [200, 409]);
  const body = await pair.find((x) => x.ok).text();
  assert.ok(!body.includes(result.choices[0].message.content));
  assert.deepEqual(
    (await openResponse(session, JSON.parse(body))).payload,
    result,
  );
  const next = await restart();
  assert.equal((await next.post(wire)).status, 409);
  assert.equal(requests.length, 1);
});

test("mode swaps, wrong pins, unapproved model names, network options, browser callers and plaintext are rejected", async (t) => {
  const { requests, baseURL, client, prepare, post } = await fixture(t);
  await assert.rejects(runSealed({ ...client, pin: "0".repeat(64) }));
  await assert.rejects(runSealed({ ...client, mode: "qavvi-gateway" }));
  assert.equal(
    (await fetch(baseURL + "/manifest?model=unexpected")).status,
    400,
  );
  assert.equal((await post({ messages })).status, 400);
  const valid = await prepare();
  assert.equal(
    (await post(valid.wire, { origin: "https://invalid.example" })).status,
    403,
  );
  const worker = await createWorker(seed);
  const other = await makeManifest(worker, { mode: "qavvi-gateway", model });
  assert.equal(
    (await post((await prepare({ messages }, other)).wire)).status,
    400,
  );
  for (const extra of [
    { url: "https://example.org" },
    { max_tokens: 20000 },
    { stream: true },
    { messages: [{ role: "tool", content: "No" }] },
  ]) {
    assert.equal(
      (await post((await prepare({ messages, ...extra })).wire)).status,
      400,
    );
  }
  assert.equal(requests.length, 0);
});

test("model mismatches and redirects produce no receipt or fallback", async (t) => {
  let next = 0;
  const { prepare, post, requests } = await fixture(t, (_, res) => {
    if (next++ === 0) {
      res.writeHead(307, { Location: "http://127.0.0.1:1/other" });
      res.end();
      return;
    }
    res.end(JSON.stringify({ ...result, model: "other" }));
  });
  for (let i = 0; i < 2; i++) {
    const response = await post((await prepare()).wire);
    assert.equal(response.status, 502);
    const text = await response.text();
    assert.ok(!text.includes("receipt"));
    assert.ok(!text.includes(result.choices[0].message.content));
  }
  assert.equal(requests.length, 2);
});

test("a single worker bounds anonymous completion attempts", async (t) => {
  const { post } = await fixture(t);
  for (let i = 0; i < 12; i++) assert.equal((await post({})).status, 400);
  assert.equal((await post({})).status, 429);
});
