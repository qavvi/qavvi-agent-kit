import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fetchVerifiedFinality } from "../src/capsules/finality-client.js";
import { verifyFinalityBundle } from "../src/capsules/finality-core.js";

const read = (name) =>
  JSON.parse(
    readFileSync(
      new URL(
        "../examples/solana/finality-demo/" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
const trust = read("trust"),
  target = read("target"),
  bundle = read("bundle");
const baseURL = "https://proofs.example";
const token = "1a".repeat(32); // Synthetic fixture only.
const expected = verifyFinalityBundle(bundle, trust, target);
const url =
  baseURL + "/v1/finality/blocks/" + target.slot + "/" + target.blockId;
const client = (fetch, extra = {}) =>
  fetchVerifiedFinality({ baseURL, trust, target, fetch, ...extra });
const json = (data = bundle) => Response.json(data);
const headers = { "content-type": "application/json; charset=UTF-8" };

test("only the independently selected block is sent and verification uses a local snapshot", async () => {
  const input = structuredClone({ trust, target });
  let transport;
  const result = await client(
    async (request, init) => {
      transport = { request, init };
      input.trust.epochDigests.fill("0".repeat(64));
      input.trust.shredVersion++;
      input.target.slot = "0";
      input.target.blockId = bundle.proofs[0].blockId;
      return json();
    },
    { ...input, baseURL: baseURL + "/", token },
  );
  assert.equal(transport.request, url);
  assert.deepEqual(transport.init.headers, {
    authorization: "Bearer " + token,
    accept: "application/json",
  });
  const { method, credentials, redirect, referrerPolicy, cache, body } =
    transport.init;
  assert.deepEqual(
    [method, credentials, redirect, referrerPolicy, cache, body],
    ["GET", "omit", "error", "no-referrer", "no-store", undefined],
  );
  assert.deepEqual(result, expected);
  assert.equal(result.scope, "block-only");
  assert.equal(result.transactionInclusionVerified, false);
});

test("changing wrong pins or target during the request cannot convert rejection to verification", async () => {
  for (const change of ["pin", "target"]) {
    const input = structuredClone({ trust, target });
    if (change === "pin") input.trust.epochDigests[0] = "0".repeat(64);
    else input.target.blockId = bundle.proofs[0].blockId;
    await assert.rejects(
      client(async () => {
        input.trust.epochDigests[0] = trust.epochDigests[0];
        input.target.blockId = target.blockId;
        return json();
      }, input),
      /proof verification failed/,
    );
  }
});

test("invalid settings, unsafe destinations and malformed targets fail before sending", async () => {
  let calls = 0;
  const send = async () => {
    calls++;
    return json();
  };
  for (const endpoint of [
    "http://example.org",
    "http://localhost",
    "http://127.1",
    "http://127.0.0.2",
    "http://[::1]",
    "http://0x7f000001",
    "http://0177.0.0.1",
    "http://2130706433",
    "http://127.0.0.1:0",
    "http://127.0.0.1@other.example",
    "https://user:pass@proofs.example",
    "https://@example.com",
    "https://example.com?",
    "https://example.com#",
    "https://example.com/../",
    "https://example.com/api",
    "https://example.com\\api",
    "https://example.com//",
    "https://ex\nample.com",
    "https://proofs.example:65536",
    "https://%65xample.com",
    "file:///tmp/a",
    null,
    {},
  ])
    await assert.rejects(client(send, { baseURL: endpoint }), /settings/);
  for (const invalid of [
    { token: token.toUpperCase() },
    { token: "" },
    { token: token + "\n" },
    { token: token.slice(0, -1) },
    { timeoutMs: 0 },
    { timeoutMs: 2147483648 },
    { timeoutMs: 1.5 },
    { maxBytes: NaN },
    { maxBytes: 0 },
    { maxBytes: 64 * 1024 * 1024 + 1 },
    { signal: {} },
    { target: { ...target, slot: "123" } },
    { target: { ...target, slot: "01250" } },
    { target: { ...target, blockId: "bad/path" } },
    { trust: { ...trust, epochDigests: [] } },
    { target: { ...target, remote: true } },
    { trust: null },
  ])
    await assert.rejects(client(send, invalid), /settings/);
  assert.equal(calls, 0);
});

test("a remote success claim cannot substitute for votes, pins or epoch continuity", async () => {
  for (const edit of [
    (b) => Object.assign(b, { verified: true }),
    (b) => Object.assign(b, { trust }),
    (b) => b.proofs.pop(),
    (b) => b.epochs.pop(),
    (b) => {
      b.epochs[0].validators[0].stake = "999999";
    },
    (b) => {
      const c = b.proofs[1].chunks;
      const part = Buffer.from(c[0], "base64");
      part[77] ^= 1;
      c[0] = part.toString("base64");
    },
  ]) {
    const b = structuredClone(bundle);
    edit(b);
    await assert.rejects(
      client(async () => json(b)),
      /verification failed/,
    );
  }
  await assert.rejects(
    client(async () => json(expected)),
    /verification failed/,
  );
});

function tracked(body, opts = {}) {
  let cancelled = false;
  const stream = new ReadableStream({
    start(c) {
      if (body) c.enqueue(body);
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(stream, { headers, ...opts });
  return { response, cancelled: () => cancelled };
}

test("redirects, errors and non-JSON are cancelled with no retry or untrusted content in errors", async () => {
  const secret = "do-not-forward";
  for (const opts of [
    ...[201, 301, 401, 403, 404, 409, 413, 503].map((status) => ({ status })),
    ...[
      "text/html",
      "application/json;unknown=x",
      "application/json; charset=utf-16",
      "application/jsonx",
      "",
    ].map((value) => ({ headers: { "content-type": value } })),
    { headers: { ...headers, "content-length": "-1" } },
    { redirected: true },
    { url: baseURL + "/wrong" },
  ]) {
    const info = tracked(Buffer.from(secret), opts);
    for (const key of ["url", "redirected"])
      if (key in opts)
        Object.defineProperty(info.response, key, { value: opts[key] });
    let calls = 0,
      signal;
    await assert.rejects(
      client(
        async (_, init) => {
          signal = init.signal;
          calls++;
          return info.response;
        },
        { token },
      ),
      (e) => {
        assert.ok(
          !e.message.includes(token) &&
            !e.message.includes(baseURL) &&
            !e.message.includes(secret),
        );
        assert.equal(e.cause, undefined);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.ok(info.cancelled());
    assert.equal(signal.aborted, true);
  }
  await assert.rejects(
    client(
      () => {
        throw Error(token + secret + url);
      },
      { token },
    ),
    { message: "Finality proof request failed." },
  );
  await assert.rejects(
    client(async () => new Response(secret, { headers })),
    { message: "Invalid finality proof response." },
  );
  await assert.rejects(
    client(async () => new Response(Buffer.from([0xff, 0xfe]), { headers })),
    /Invalid finality/,
  );
});

test("valid responses stream across byte boundaries within the actual and advertised size cap", async () => {
  const bytes = Buffer.from(" ".repeat(70000) + JSON.stringify(bundle));
  const response = new Response(
    new ReadableStream({
      start(c) {
        for (let offset = 0; offset < bytes.length; offset += 401)
          c.enqueue(bytes.subarray(offset, offset + 401));
        c.close();
      },
    }),
    { headers },
  );
  let sent;
  const result = await client(
    async (...args) => {
      sent = args;
      return response;
    },
    { maxBytes: bytes.length, baseURL: "http://127.0.0.1:8080" },
  );
  assert.deepEqual(result, expected);
  assert.equal(sent[1].headers.authorization, undefined);
  assert.equal(sent[0], url.replace(baseURL, "http://127.0.0.1:8080"));
  for (const len of [undefined, "1", "524288"]) {
    const info = tracked(bytes, {
      headers: len ? { ...headers, "content-length": len } : headers,
    });
    await assert.rejects(
      client(async () => info.response, { maxBytes: bytes.length - 1 }),
      /size limit/,
    );
    assert.equal(info.cancelled(), true);
  }
});

test("abort and timeout cover both stalled transports and partially received responses", async () => {
  const caller = new AbortController();
  caller.abort(Error(token));
  let called = false;
  await assert.rejects(
    client(
      async () => {
        called = true;
        return json();
      },
      { signal: caller.signal },
    ),
    /cancelled/,
  );
  assert.equal(called, false);
  const late = tracked(null);
  let release;
  await assert.rejects(
    client(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
      { timeoutMs: 10 },
    ),
    /timed out/,
  );
  release(late.response);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(late.cancelled(), true);
  for (const callerAbort of [true, false]) {
    const info = tracked(Buffer.from("{"));
    const stop = new AbortController();
    let signal;
    const pending = client(
      async (_, init) => {
        signal = init.signal;
        return info.response;
      },
      { signal: stop.signal, timeoutMs: callerAbort ? 30000 : 10 },
    );
    if (callerAbort) stop.abort(Error(token));
    await assert.rejects(pending, callerAbort ? /cancelled/ : /timed out/);
    assert.equal(signal.aborted, true);
    assert.equal(info.cancelled(), true);
  }
});
