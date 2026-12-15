import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { startRelay } from "../src/relay/http.mjs";
import { gpuId } from "../review/shared/gpu-models.js";

const model = "qwen3-0.6b";
const hex = () => randomBytes(32).toString("hex");
const messages = [
  { role: "system", content: "Edit the text briefly." },
  { role: "user", content: "Synthetic confidential draft." },
  { role: "assistant", content: "Revised draft for local review." },
  { role: "user", content: "Shorten the first sentence." },
];
const answer = "Shorter draft.";
const chat = "/v1/chat/completions";
const request = fetch.bind(globalThis);
function cleanup(t, server) {
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
}

async function local(t, handler, limit = 5) {
  const key = hex();
  const calls = [];
  const evidence = {
    manifest: { mode: "private-worker", model },
    receipt: { id: hex() },
  };
  const result = { answer, finish: "stop", evidence };
  const paired = {
    model,
    fingerprint: hex(),
    async complete(input, signal) {
      calls.push({ input, signal });
      return handler ? handler(result) : result;
    },
  };
  // Our test client connects only to the ephemeral loopback listener.
  // Any attempt by the relay to contact a remote service fails the test.
  const external = t.mock.method(globalThis, "fetch", () => {
    throw Error("Unexpected network request");
  });
  t.after(() => assert.equal(external.mock.callCount(), 0));
  const server = await startRelay({ key, port: 0, paired, limit });
  cleanup(t, server);
  const { port, address } = server.address();
  assert.equal(address, "127.0.0.1");
  const origin = "http://127.0.0.1:" + port;
  const auth = { authorization: "Bearer " + key };
  const get = (path, headers = auth) =>
    request(origin + path, { headers, redirect: "error" });
  const send = (change = {}, headers = auth) =>
    request(origin + chat, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ model, messages, ...change }),
    });
  return { get, send, calls, evidence, key, fingerprint: paired.fingerprint };
}

async function checkReceipt(local, reply, id) {
  const path = reply.headers.get("x-qavvi-receipt");
  assert.equal(path, "/v1/receipts/" + id);
  assert.equal((await local.get(path, {})).status, 401);
  const proof = await local.get(path);
  assert.equal(proof.status, 200);
  assert.equal(proof.headers.get("cache-control"), "no-store");
  assert.deepEqual(await proof.json(), local.evidence);
}

test("the authenticated paired relay exposes exactly the paired model", async (t) => {
  const { get, send, calls, key, fingerprint } = await local(t);
  assert.equal((await get("/v1/models", {})).status, 401);
  assert.equal(
    (await get("/v1/models", { authorization: "Bearer " + hex() })).status,
    401,
  );
  assert.equal((await send({}, {})).status, 401);
  assert.equal(
    (
      await send(
        {},
        { authorization: "Bearer " + key, origin: "https://qavvi.xyz" },
      )
    ).status,
    403,
  );
  const res = await get("/v1/models");
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.object, "list");
  assert.deepEqual(
    body.data.map((m) => m.id),
    [model],
  );
  assert.equal(body.data[0].qavvi.mode, "private-worker");
  assert.equal(body.data[0].qavvi.fingerprint, fingerprint);
  assert.ok(!JSON.stringify(body).includes(key));
  assert.equal(calls.length, 0);
});

test("JSON chat delivers the role history and token bound only, with separately authenticated evidence", async (t) => {
  const relay = await local(t);
  const res = await relay.send({ max_tokens: 78 });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-qavvi-execution"), "private-worker");
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.match(body.id, /^chatcmpl-[a-f0-9]{32}$/);
  assert.equal(body.object, "chat.completion");
  assert.equal(body.model, model);
  assert.deepEqual(body.choices, [
    {
      index: 0,
      message: { role: "assistant", content: answer },
      finish_reason: "stop",
    },
  ]);
  assert.ok(!JSON.stringify(body).includes(relay.evidence.receipt.id));
  assert.equal(relay.calls.length, 1);
  assert.ok(relay.calls[0].signal instanceof AbortSignal);
  assert.deepEqual(relay.calls[0].input, { messages, max_tokens: 78 });
  await checkReceipt(relay, res, body.id);
});

test("SSE sends no headers or content before verification and keeps the worker's finish reason", async (t) => {
  let ready, release;
  const started = new Promise((resolve) => {
    ready = resolve;
  });
  const hold = new Promise((resolve) => {
    release = resolve;
  });
  const relay = await local(t, async (result) => {
    ready();
    await hold;
    return { ...result, finish: "length" };
  });
  let responded = false;
  const pending = relay
    .send({ stream: true, max_completion_tokens: 23 })
    .then((res) => {
      responded = true;
      return res;
    });
  try {
    assert.equal(
      await Promise.race([
        started.then(() => "started"),
        pending.then(() => "early"),
      ]),
      "started",
    );
    assert.equal((await relay.send()).status, 429);
    assert.equal(responded, false);
  } finally {
    release();
  }
  const res = await pending;
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-qavvi-execution"), "private-worker");
  assert.match(res.headers.get("content-type"), /^text\/event-stream/);
  const events = (await res.text()).trim().split("\n\n");
  assert.equal(events.pop(), "data: [DONE]");
  const frames = events.map((event) => JSON.parse(event.slice(6)));
  assert.equal(frames.length, 2);
  const id = frames[0].id;
  for (const frame of frames) {
    assert.equal(frame.id, id);
    assert.equal(frame.object, "chat.completion.chunk");
    assert.equal(frame.model, model);
  }
  assert.deepEqual(frames[0].choices[0].delta, {
    role: "assistant",
    content: answer,
  });
  assert.equal(frames[1].choices[0].finish_reason, "length");
  assert.equal(relay.calls.length, 1);
  assert.deepEqual(relay.calls[0].input, { messages, max_tokens: 23 });
  await checkReceipt(relay, res, id);
});

test("unsupported generation options and a different model are rejected before dispatch or quota use", async (t) => {
  const relay = await local(t, undefined, 1);
  for (const change of [
    { model: gpuId },
    { model: "unknown" },
    { temperature: 0 },
    { top_p: 0 },
    { temperature: 0.7 },
    { top_p: 1 },
    { tools: [] },
    { max_tokens: 0 },
    { store: true },
    { messages: [{ role: "user", content: relay.key }] },
  ]) {
    const res = await relay.send(change);
    assert.equal(res.status, 400);
    assert.equal(res.headers.get("x-qavvi-receipt"), null);
  }
  assert.equal(relay.calls.length, 0);
  assert.equal((await relay.send()).status, 200);
  assert.equal(relay.calls.length, 1);
  assert.equal((await relay.send()).status, 429);
});

test("a paired worker cannot be combined with another execution path", async (t) => {
  const complete = async () => assert.fail("unexpected dispatch");
  const paired = { model, fingerprint: hex(), complete };
  for (const options of [
    { gateway: { model: { id: "another-model" }, complete } },
    { agent: {} },
    { complete },
    { encoder: { embed() {} } },
    { transcriber: { transcribe() {} } },
    { localOnly: true },
    { paired: { ...paired, model: "invalid model" } },
    { paired: { ...paired, fingerprint: "bad" } },
    { paired: { ...paired, complete: null } },
  ]) {
    await assert.rejects(async () => {
      const server = await startRelay({
        key: hex(),
        port: 0,
        paired,
        ...options,
      });
      cleanup(t, server);
    }, /Invalid relay settings/);
  }
});

test("worker failure returns a sanitized non-retryable response without publishing a receipt", async (t) => {
  const relay = await local(
    t,
    () => {
      throw Error("sensitive worker detail " + messages[1].content);
    },
    1,
  );
  const res = await relay.send({ stream: true });
  assert.equal(res.status, 424);
  assert.equal(res.headers.get("x-should-retry"), "false");
  assert.equal(res.headers.get("x-qavvi-receipt"), null);
  assert.match(res.headers.get("content-type"), /^application\/json/);
  const body = await res.json();
  assert.equal(body.error.code, "private_worker_failed");
  assert.ok(!JSON.stringify(body).includes("sensitive worker detail"));
  assert.ok(!JSON.stringify(body).includes(messages[1].content));
  assert.equal((await relay.send()).status, 429);
  assert.equal(relay.calls.length, 1);
});

test("empty or malformed answers, missing proof and credential echoes are withheld", async (t) => {
  let override;
  const relay = await local(t, (result) => ({ ...result, ...override }));
  for (const change of [
    { answer: " " },
    { answer: "qavvi-pair-v1:synthetic-redacted" },
    { answer: "Unexpected key " + relay.key },
    { finish: "other" },
    { evidence: null },
  ]) {
    override = change;
    const response = await relay.send();
    assert.equal(response.status, 424);
    assert.equal(response.headers.get("x-qavvi-receipt"), null);
    const body = await response.json();
    assert.equal(body.error.code, "private_worker_failed");
    assert.ok(!JSON.stringify(body).includes(relay.key));
    assert.ok(!JSON.stringify(body).includes("synthetic-redacted"));
  }
  assert.equal(relay.calls.length, 5);
});
