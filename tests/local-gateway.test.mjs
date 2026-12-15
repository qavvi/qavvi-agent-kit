import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { appKey, gatewayKey } from "../src/relay/key.mjs";
import { startGateway, verifyGatewayReceipt } from "../src/relay/gateway.mjs";

const secret = () => randomBytes(32).toString("hex");
const model = "test-1";
const chat = "/v1/chat/completions";
const example = "Keep this short.";
const message = (content) => ({ role: "user", content });
const reply = (content = "Received.", options = {}) =>
  Response.json({
    model,
    choices: [
      { finish_reason: "stop", message: { role: "assistant", content } },
    ],
    usage: { prompt_tokens: 6, completion_tokens: 2, total_tokens: 8 },
    ...options,
  });
const scratch = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-gateway-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  return dir;
};

async function launch(t, opts = {}) {
  const key = secret();
  const token = "fixture-" + randomBytes(16).toString("hex");
  const reviews = [],
    calls = [];
  const { approve = () => true, send = () => reply(), ...settings } = opts;
  const { server, id, fingerprint } = await startGateway({
    key,
    token,
    model,
    port: 0,
    provider: "openai",
    ...settings,
    approve: (preview, signal) => {
      reviews.push(preview);
      return approve(preview, signal);
    },
    send: (url, init) => {
      calls.push({ url, init });
      return send(url, init);
    },
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const root = "http://127.0.0.1:" + server.address().port;
  const request = (path, body, headers = {}, signal) =>
    fetch(root + path, {
      method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + key,
        ...headers,
      },
      signal,
    });
  const ask = (content = example, options = {}, headers = {}, signal) =>
    request(
      chat,
      { model: id, messages: [message(content)], ...options },
      headers,
      signal,
    );
  return { request, ask, token, key, fingerprint, id, calls, reviews };
}

test("dedicated gateway key stays separate and uses a fresh signing identity", async (t) => {
  const home = await scratch(t);
  const local = await appKey({}, home);
  const key = await gatewayKey({ QAVVI_LOCAL_KEY: local }, home);
  assert.ok(key !== local && key === (await gatewayKey({}, home)));
  const a = await launch(t);
  const b = await launch(t);
  assert.notEqual(a.fingerprint, b.fingerprint);
  const listing = await (await a.request("/v1/models")).json();
  assert.deepEqual(
    listing.data.map((m) => m.id),
    ["reviewed/openai/" + model],
  );
  assert.equal(listing.data[0].qavvi.fingerprint, a.fingerprint);
  assert.equal(listing.data[0].qavvi.execution, "reviewed-external");
  assert.equal(
    (await a.ask(example, {}, { Authorization: "Bearer " + local })).status,
    401,
  );
  assert.equal(
    (await a.ask(example, {}, { Origin: "https://example.org" })).status,
    403,
  );
  assert.equal((await a.ask(example, { model })).status, 400);
  assert.equal((await a.ask(example, { tools: [] })).status, 400);
  assert.equal(
    (await a.ask(example, { base_url: "https://example.org" })).status,
    400,
  );
  assert.equal((await a.ask(example, { max_tokens: 2049 })).status, 400);
  assert.equal((await a.ask(a.key)).status, 400);
  assert.equal((await a.ask(a.token)).status, 422);
  assert.equal((await a.ask("token=superSecret1234")).status, 422);
  assert.equal(
    (await a.ask("-----BEGIN PRIVATE KEY-----\nsynthetic")).status,
    422,
  );
  assert.equal(a.reviews.length, 0);
  assert.equal(a.calls.length, 0);
});

test("review covers exact outbound bytes across turns and returns a locally signed record", async (t) => {
  const gateway = await launch(t);
  const address = "friend@example.org";
  const response = await gateway.ask(
    example,
    {
      messages: [
        message("Reach " + address),
        { role: "assistant", content: address },
        message("Hi!\u001b[2J\u202e"),
      ],
      max_tokens: 60,
    },
    { "X-Test": "omit" },
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-qavvi-execution"), "reviewed-external");
  const result = await response.json();
  const answer = result.choices[0].message.content;
  assert.equal(answer, "Received.");
  assert.equal(gateway.calls.length, 1);
  const { endpoint, body, redactions } = gateway.reviews[0];
  const { url, init } = gateway.calls[0];
  assert.equal(url, "https://api.openai.com/v1/chat/completions");
  assert.equal(url, endpoint);
  assert.equal(init.body, body);
  assert.equal(init.redirect, "error");
  assert.equal(init.credentials, "omit");
  assert.ok(init.headers.authorization === "Bearer " + gateway.token);
  assert.deepEqual(Object.keys(init.headers).sort(), [
    "accept",
    "authorization",
    "content-type",
  ]);
  assert.equal(redactions, 2);
  assert.doesNotMatch(body, /[^\x20-\x7e]/);
  assert.ok(!body.includes(address) && !body.includes(gateway.key));
  assert.deepEqual(JSON.parse(body), {
    model,
    messages: [
      message("Reach [EMAIL_1]"),
      { role: "assistant", content: "[EMAIL_1]" },
      message("Hi!\u001b[2J\u202e"),
    ],
    stream: false,
    max_completion_tokens: 60,
    store: false,
  });
  const receiptPath = response.headers.get("x-qavvi-receipt");
  assert.equal(receiptPath, "/v1/receipts/" + result.id);
  const evidence = Buffer.from(
    await (await gateway.request(receiptPath)).text(),
  );
  for (const value of [answer, address, gateway.token, gateway.key, "EMAIL_1"])
    assert.ok(!evidence.includes(value));
  const checked = verifyGatewayReceipt(evidence, gateway.fingerprint, {
    request: body,
    answer,
  });
  assert.equal(checked.id, result.id);
  assert.equal(checked.redactions, 2);
  assert.equal(checked.provider, "openai");
  for (const values of [{ request: body + " " }, { answer: "changed" }])
    assert.throws(() =>
      verifyGatewayReceipt(evidence, gateway.fingerprint, values),
    );
  assert.throws(() => verifyGatewayReceipt(evidence, secret()));
  for (const [field, replacement] of [
    ["provider", "gemini"],
    ["redactions", 0],
    ["strict", true],
    ["extra", ""],
  ]) {
    const modified = JSON.parse(evidence);
    modified.record[field] = replacement;
    assert.throws(() =>
      verifyGatewayReceipt(
        Buffer.from(JSON.stringify(modified)),
        gateway.fingerprint,
      ),
    );
  }
  const file = join(await scratch(t), "test.json");
  await writeFile(file, evidence);
  const resultCLI = spawnSync(
    process.execPath,
    [
      "cli/local-gateway.mjs",
      "verify",
      "--receipt",
      file,
      "--fingerprint",
      gateway.fingerprint,
    ],
    { encoding: "utf8" },
  );
  assert.equal(resultCLI.status, 0);
  assert.equal(JSON.parse(resultCLI.stdout).localSignature, true);
});

test("strict policy blocks every detection and requires explicit review even for unmasked text", async (t) => {
  const a = await launch(t, { strict: true, approve: () => false, limit: 2 });
  assert.equal((await a.ask("hi person@example.com")).status, 422);
  assert.equal(a.reviews.length, 0);
  assert.equal((await a.ask()).status, 422);
  assert.equal(a.reviews.length, 1);
  assert.equal((await a.ask()).status, 429);
  assert.equal(a.calls.length, 0);
  const b = await launch(t, { approve: () => "yes" });
  assert.equal((await b.ask()).status, 422);
  const c = await launch(t, {
    approve: () => {
      throw Error("private");
    },
  });
  assert.equal((await c.ask()).status, 422);
  assert.equal(b.calls.length + c.calls.length, 0);
});

test("a pending review excludes other calls and disconnect cancels dispatch", async (t) => {
  const arrived = Promise.withResolvers(),
    done = Promise.withResolvers();
  const a = await launch(t, {
    approve: async (_, signal) => {
      arrived.resolve();
      await new Promise((resolve) =>
        signal.addEventListener("abort", resolve, { once: true }),
      );
      done.resolve();
      return true;
    },
  });
  const controller = new AbortController();
  const first = a.ask(example, {}, {}, controller.signal);
  await arrived.promise;
  assert.equal((await a.ask()).status, 429);
  controller.abort();
  await assert.rejects(first);
  await done.promise;
  assert.equal(a.calls.length, 0);
});

test("other fixed providers use their own endpoints and buffer the stream", async (t) => {
  for (const [provider, url] of [
    [
      "gemini",
      "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
    ],
    ["anthropic", "https://api.anthropic.com/v1/chat/completions"],
  ]) {
    const a = await launch(t, { provider });
    const response = await a.ask(example, {
      stream: true,
      max_completion_tokens: 48,
    });
    assert.equal(response.status, 200);
    assert.match(await response.text(), /data: \[DONE\]/);
    assert.equal(a.calls[0].url, url);
    assert.deepEqual(JSON.parse(a.calls[0].init.body), {
      model,
      messages: [message(example)],
      stream: false,
      max_tokens: 48,
    });
  }
  for (const invalid of [
    { provider: "https://example.org" },
    { model: "a?b" },
    { strict: "no" },
    { token: "missing" },
  ]) {
    await assert.rejects(launch(t, invalid));
  }
});

test("never retries, falls back, releases provider errors or accepts a different model", async (t) => {
  for (const send of [
    () => Response.redirect("https://example.org"),
    () => new Response("private provider error", { status: 500 }),
    () => reply("private provider error", { model: "unexpected" }),
    () => reply("x".repeat(530000)),
    (_, init) => reply(init.headers.authorization),
    () => {
      throw Error("private provider error");
    },
  ]) {
    const a = await launch(t, { send });
    const res = await a.ask();
    assert.equal(res.status, 424);
    assert.equal(res.headers.get("x-qavvi-receipt"), null);
    assert.equal(a.calls.length, 1);
    const text = await res.text();
    assert.ok(
      !text.includes(a.token) && !text.includes("private provider error"),
    );
  }
});
