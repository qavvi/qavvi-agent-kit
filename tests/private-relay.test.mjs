import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { chmod, link, mkdtemp, stat, rm } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startRelay } from "../src/relay/http.mjs";
import { appKey } from "../src/relay/key.mjs";
import { base, MossAccessError, privateTransport } from "../src/relay/wire.mjs";
import { confidentialChat } from "../src/relay/confidential.mjs";
import { gpuId as model, gpuModels } from "../review/shared/gpu-models.js";

const secret = () => randomBytes(32).toString("hex");
const messages = [{ role: "user", content: "synthetic prompt" }];
const prompt = { model, messages };
const receipt = { evidence: "synthetic" };
const result = {
  text: "verified output",
  receipt,
  finish: "stop",
  usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
};
const chat = "/v1/chat/completions";

async function local(t, complete, limit = 2, pinnedModel) {
  const key = secret();
  const server = await startRelay({
    key,
    port: 0,
    limit,
    complete,
    pinnedModel,
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const { port, address } = server.address();
  assert.equal(address, "127.0.0.1");
  const origin = "http://" + address + ":" + port;
  const auth = { authorization: "Bearer " + key };
  const get = (path, headers = {}) =>
    fetch(origin + path, { headers: { ...auth, ...headers } });
  const post = (body, headers = {}) =>
    fetch(origin + chat, {
      method: "POST",
      headers: { ...auth, "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { key, origin, get, post, auth };
}
test("Private relay accepts only owner access and private key material", async (t) => {
  const key = secret();
  assert.ok((await appKey({ QAVVI_LOCAL_KEY: key })) === key);
  await assert.rejects(appKey({ QAVVI_LOCAL_KEY: "short" }));
  if (!process.getuid) return;
  const root = await mkdtemp(join(tmpdir(), "qavvi-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, ".qavvi", "relay.key");
  const generated = await appKey({}, root);
  assert.ok(generated.length === 64 && (await appKey({}, root)) === generated);
  assert.equal((await stat(path)).mode & 0o077, 0);
  await chmod(path, 0o640);
  await assert.rejects(appKey({}, root));
  await chmod(path, 0o600);
  await link(path, path + ".alias");
  await assert.rejects(appKey({}, root));
});
test("Models and local endpoints require a non-browser client with explicit bearer and exact host", async (t) => {
  const { origin, get, auth } = await local(t, () => assert.fail());
  assert.equal((await fetch(origin + "/v1/models")).status, 401);
  assert.equal(
    (await get("/v1/models", { authorization: "Bearer " + secret() })).status,
    401,
  );
  for (const headers of [
    { origin: "https://example.test" },
    { referer: "https://example.test" },
    { "sec-fetch-site": "cross-site" },
    { cookie: "x=x" },
  ]) {
    assert.equal((await get("/v1/models", headers)).status, 403);
  }
  const status = await new Promise((resolve, reject) => {
    const req = request(
      origin + "/v1/models",
      { headers: { ...auth, host: "example.test" } },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 403);
  assert.equal((await get("/v1/models?redirect=1")).status, 404);
  const models = await get("/v1/models");
  assert.equal(models.headers.get("access-control-allow-origin"), null);
  assert.deepEqual(
    (await models.json()).data.map((m) => m.id),
    gpuModels.map((m) => m.id),
  );
});
test("Pinned relay enforces the advertised model before attempts and never switches on failure", async (t) => {
  const pin = gpuModels.find(({ id }) => id !== model).id;
  const calls = [];
  const { get, post, origin } = await local(
    t,
    async (args) => {
      calls.push(args.model);
      if (calls.length === 2) throw Error("Synthetic provider failure");
      return result;
    },
    2,
    pin,
  );
  assert.equal((await fetch(origin + "/v1/models")).status, 401);
  const allowed = { model: pin, messages };
  assert.equal((await post(allowed, { authorization: "" })).status, 401);
  const list = await (await get("/v1/models")).json();
  assert.deepEqual(
    list.data.map(({ id }) => id),
    [pin],
  );
  for (const id of [
    model,
    pin.toLowerCase(),
    pin + " ",
    pin + "\n",
    "*",
    undefined,
  ]) {
    const rejected = await post({ model: id, messages, stream: true });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.headers.get("x-should-retry"), "false");
    assert.equal(rejected.headers.get("x-qavvi-receipt"), null);
  }
  assert.deepEqual(calls, []);
  const reply = await post(allowed);
  assert.equal(reply.status, 200);
  assert.equal((await reply.json()).model, pin);
  const failed = await post(allowed);
  assert.equal(failed.status, 424);
  assert.equal(failed.headers.get("x-should-retry"), "false");
  assert.equal((await post(allowed)).status, 429);
  assert.deepEqual(calls, [pin, pin]);
});

test("Pinned relay rejects unknown IDs, mixed modes and invalid session caps before listening", async () => {
  for (const settings of [
    { pinnedModel: null },
    { pinnedModel: "" },
    { pinnedModel: [model] },
    { pinnedModel: model + " " },
    { pinnedModel: "unknown" },
    { paired: { model, complete() {}, fingerprint: secret() } },
    { gateway: { model: { id: model }, complete() {} } },
    { agent: {} },
    { encoder: { embed() {} } },
    { transcriber: { transcribe() {} } },
    { localOnly: true },
    { limit: 0 },
    { limit: 1.5 },
    { limit: 101 },
    { limit: "10" },
  ]) {
    await assert.rejects(
      startRelay({ key: secret(), port: 0, pinnedModel: model, ...settings }),
      /Invalid relay settings/,
    );
  }
});

test(
  "Private relay CLI rejects conflicting or deceptive model and limit flags",
  {
    skip:
      process.versions.node.localeCompare("24.22.1", "en", { numeric: true }) <
      0,
  },
  () => {
    const cli = fileURLToPath(
      new URL("../cli/private-relay.mjs", import.meta.url),
    );
    const pin = ["--model", model];
    for (const flags of [
      ["--limit", "1"],
      ["--model"],
      ["--model", model + " "],
      [...pin, ...pin],
      [...pin, "--local-only"],
      [...pin, "--with-speech"],
      [...pin, "--agent", "file", "--fingerprint", secret()],
      [...pin, "--limit", "1", "--limit", "2"],
      ...["0", "101", "1e1", "010", "1.0", " 1", "1\n", "0xf", "+1"].map(
        (n) => [...pin, "--limit", n],
      ),
    ]) {
      const run = spawnSync(process.execPath, [cli, "serve", ...flags], {
        // Even a regression must never start an unrestricted listener.
        env: { QAVVI_LOCAL_KEY: "invalid" },
        timeout: 10000,
        encoding: "utf8",
      });
      assert.equal(run.status, 2);
      assert.equal(run.stdout, "");
      assert.doesNotMatch(run.stderr, /listening/);
    }
  },
);

test("Only bounded text for supported models reaches inference and local headers stay local", async (t) => {
  const calls = [];
  const { key, post, get, origin } = await local(
    t,
    async (args) => {
      calls.push(args);
      return result;
    },
    1,
  );
  for (const change of [
    { model: "another-model" },
    { url: "https://elsewhere.invalid" },
    { tools: [] },
    { store: true },
    { messages: [] },
    { messages: [{ role: "tool", content: "external" }] },
    { messages: [{ role: "user", content: [{ image_url: "secret" }] }] },
    { messages: [{ role: "user", content: "a".repeat(12001) }] },
    { messages: [{ role: "user", content: "a".repeat(99000) }] },
    { messages: [{ role: "user", content: key }] },
    { messages: Array(18).fill(messages[0]) },
    { max_tokens: 2049 },
    { max_tokens: 1, max_completion_tokens: 1 },
    { stream_options: { include_usage: true } },
  ])
    assert.equal((await post({ ...prompt, ...change })).status, 400);
  assert.equal(
    (await post(prompt, { "content-type": "text/plain" })).status,
    400,
  );
  assert.equal(calls.length, 0);
  const reply = await post(
    { ...prompt, max_completion_tokens: 70, temperature: 0.2, top_p: 0.9 },
    { "x-api-key": "untrusted" },
  );
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get("cache-control"), "no-store");
  assert.deepEqual(calls, [
    { model, messages, max_tokens: 70, temperature: 0.2, top_p: 0.9 },
  ]);
  const json = await reply.json();
  assert.equal(json.choices[0].message.content, result.text);
  assert.equal(json.object, "chat.completion");
  assert.deepEqual(json.usage, result.usage);
  const path = reply.headers.get("x-qavvi-receipt");
  assert.equal(path, "/v1/receipts/" + json.id);
  assert.equal((await fetch(origin + path)).status, 401);
  assert.deepEqual(await (await get(path)).json(), receipt);
  assert.equal((await post(prompt)).status, 429);
  assert.equal(calls.length, 1);
});
test("Buffered streaming waits for verification, blocks concurrent calls and hides upstream errors", async (t) => {
  let resolve;
  let started;
  const waiting = new Promise((r) => {
    resolve = r;
  });
  const active = new Promise((r) => {
    started = r;
  });
  let attempts = 0;
  const { post } = await local(t, async () => {
    if (attempts++) throw Error(messages[0].content);
    started();
    return waiting;
  });
  let released = false;
  const reply = post({
    ...prompt,
    stream: true,
    stream_options: { include_usage: true },
  }).then((r) => {
    released = true;
    return r;
  });
  await active;
  assert.equal((await post(prompt)).status, 429);
  assert.equal(released, false);
  resolve(result);
  const sse = await reply;
  assert.match(sse.headers.get("content-type"), /^text\/event-stream/);
  const data = (await sse.text())
    .trim()
    .split("\n\n")
    .map((v) => v.slice(6));
  assert.equal(JSON.parse(data[0]).choices[0].delta.content, result.text);
  assert.equal(JSON.parse(data[1]).choices[0].finish_reason, "stop");
  assert.deepEqual(JSON.parse(data[2]).usage, result.usage);
  assert.equal(data[3], "[DONE]");
  const failed = await post(prompt);
  assert.equal(failed.status, 424);
  assert.equal(failed.headers.get("x-should-retry"), "false");
  assert.ok(!(await failed.text()).includes(messages[0].content));
  assert.equal((await post(prompt)).status, 429);
  assert.equal(attempts, 2);
});
test("Offline or malformed gateway evidence blocks the prompt before dispatch", async (t) => {
  const visited = [];
  let available = false;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    visited.push([req.method, new URL(req.url).pathname]);
    return Response.json(
      req.url.includes("/status?") ? { available, model } : {},
    );
  });
  await assert.rejects(confidentialChat(prompt, AbortSignal.timeout(3000)));
  assert.equal(visited.length, 1);
  available = true;
  await assert.rejects(confidentialChat(prompt, AbortSignal.timeout(3000)));
  assert.ok(visited.some(([, path]) => path.endsWith("/attestation/report")));
  assert.ok(visited.every(([method]) => method === "GET"));
});

const hash = (value) => createHash("sha256").update(value).digest("hex");
const id = "chatcmpl-test1234";
const signature = base + "signature/" + id + "?signing_algo=ed25519";
const completion = base + "chat/completions";
const encrypted = { model, stream: false, encrypted_request: "1".repeat(656) };
const init = {
  method: "POST",
  headers: {
    "x-signing-algo": "ed25519",
    "x-encryption-version": "4",
    "x-no-aliasing": "true",
    "x-model-pub-key": "2".repeat(64),
    "x-client-pub-key": "3".repeat(64),
    authorization: "local",
    cookie: "local",
  },
  body: JSON.stringify(encrypted),
};
const reply = JSON.stringify({
  id,
  model,
  encrypted_response: "4".repeat(240),
});
const digest = model + ":" + hash(init.body) + ":" + hash(reply);
const token =
  "near_receipt=" +
  (Date.now() + 180000) +
  "." +
  hash(digest) +
  "." +
  "5".repeat(64);
const cookie =
  token +
  "; Secure; HttpOnly; SameSite=Strict; Path=/api/confidential/v1/signature/" +
  id;
function upstream(value = cookie) {
  const headers = new Headers({ "content-type": "application/json" });
  headers.append("set-cookie", "unrelated=other");
  if (value) headers.append("set-cookie", value);
  return new Response(reply, { headers });
}
test("Encrypted transport binds the single-use receipt cookie to its exact model, wire bytes and path", async () => {
  let count = 0;
  const { wire } = privateTransport(
    model,
    AbortSignal.timeout(5000),
    async (url, options) => {
      assert.equal(options.redirect, "error");
      assert.equal(options.credentials, "omit");
      assert.equal(options.headers.authorization, undefined);
      if (count++ === 0) {
        assert.equal(url.href, completion);
        assert.equal(options.headers.cookie, undefined);
        assert.equal(options.body, init.body);
        return upstream();
      }
      assert.equal(url.href, signature);
      assert.ok(options.headers.cookie === token);
      return Response.json({ text: digest });
    },
  );
  await assert.rejects(wire(signature));
  await wire(completion, init);
  await assert.rejects(wire(completion, init));
  await assert.rejects(wire(signature.replace(id, "another123")));
  assert.equal((await (await wire(signature)).json()).text, digest);
  await assert.rejects(wire(signature));
  assert.equal(count, 2);
});
test("Plaintext requests, wrong origins, missing or misbound receipt tokens and changed evidence fail closed", async () => {
  const { wire } = privateTransport(model, AbortSignal.timeout(5000), () =>
    assert.fail(),
  );
  assert.equal(base, "https://qavvi.xyz/api/confidential/v1/");
  await assert.rejects(wire("https://example.test/chat/completions", init));
  await assert.rejects(
    wire("https://chat.qavvi.xyz/api/confidential/v1/chat/completions", init),
  );
  await assert.rejects(
    wire(completion, { ...init, body: JSON.stringify(prompt) }),
  );
  for (const invalid of [
    null,
    cookie.replace("Secure", ""),
    cookie.replace(id, "wrong-id"),
    cookie.replace(hash(digest), hash("wrong")),
  ]) {
    const transport = privateTransport(
      model,
      AbortSignal.timeout(5000),
      async () => upstream(invalid),
    );
    await assert.rejects(transport.wire(completion, init));
    await assert.rejects(transport.wire(signature));
  }
  const changed = privateTransport(
    model,
    AbortSignal.timeout(5000),
    async (url) =>
      url.href === completion ? upstream() : Response.json({ text: "changed" }),
  );
  await changed.wire(completion, init);
  await assert.rejects(changed.wire(signature));
});

test("a Moss session can only reach the fixed encrypted POST, never status, hardware or receipt checks", async (t) => {
  const getToken = t.mock.fn(async () => "fake.private.session");
  const calls = [];
  const transport = privateTransport(
    model,
    AbortSignal.timeout(5000),
    async (url, options) => {
      calls.push(new Request(url, options));
      if (String(url) === completion) return upstream();
      if (String(url) === signature) return Response.json({ text: digest });
      return Response.json({ model, available: true });
    },
    getToken,
  );
  const { wire } = transport;
  const forged = { "x-qavvi-identity": "caller.claim.value" };
  await transport.available();
  await wire(base + "model/" + encodeURIComponent(model), { headers: forged });
  await wire(
    base +
      "attestation/report?signing_algo=ed25519&include_tls_fingerprint=false&nonce=" +
      "a".repeat(64),
  );
  for (const url of [
    completion + "?a=1",
    completion + "#fragment",
    completion + "/",
    completion.replace("qavvi.xyz", "other.invalid"),
  ])
    await assert.rejects(wire(url, init));
  assert.equal(getToken.mock.callCount(), 0);
  await wire(completion, { ...init, headers: { ...init.headers, ...forged } });
  await wire(signature, { headers: forged });
  assert.equal(getToken.mock.callCount(), 1);
  assert.deepEqual(getToken.mock.calls[0].arguments, []);
  assert.equal(calls.length, 5);
  for (const req of calls) {
    assert.equal(
      req.headers.get("x-qavvi-identity"),
      req.url === completion ? "fake.private.session" : null,
    );
    assert.equal(req.redirect, "error");
    assert.equal(req.credentials, "omit");
    assert.doesNotMatch(
      req.url + (await req.text()),
      /fake\.private|caller\.claim/,
    );
  }
});

test("invalid or interrupted session lookup stops before dispatch without leaking details", async (t) => {
  const send = t.mock.fn();
  for (const provider of [
    () => "secret",
    () => "secret.value.token\r\nExtra: header",
    () => "secret.value." + "a".repeat(8192),
    async () => {
      throw Error("secret");
    },
  ]) {
    const { wire } = privateTransport(
      model,
      AbortSignal.timeout(5000),
      send,
      provider,
    );
    await assert.rejects(wire(completion, init), (err) => {
      assert.equal(err.status, 401);
      assert.equal(err.cause, undefined);
      assert.doesNotMatch(err.message, /secret/);
      return true;
    });
  }
  const abort = new AbortController();
  const { wire } = privateTransport(model, abort.signal, send, () => {
    abort.abort();
    return new Promise(() => {});
  });
  await assert.rejects(wire(completion, init), /cancelled/);
  assert.equal(send.mock.callCount(), 0);
});

test("the loopback key cannot stand in for a Qavvi wallet session", async (t) => {
  const { post } = await local(t, async () => {
    throw new MossAccessError(401);
  });
  const response = await post(prompt);
  assert.equal(response.status, 424);
  assert.equal((await response.json()).error.code, "wallet_required");
});
