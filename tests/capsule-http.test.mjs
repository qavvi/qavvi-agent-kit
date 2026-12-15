import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import {
  capsuleHttpTransport,
  handleCapsuleRequest,
} from "../src/capsules/http.js";
import {
  createSolanaWorker,
  createTransferMessage,
  inspectSolanaTransfer,
  reviewSolanaTransfer,
} from "../src/capsules/solana.js";

const url = "https://payments.example/solana/capsules";
const policy = {
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  maxLamports: "250000000",
};
const recentBlockhash = "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4";
const jsonHeaders = { "content-type": "application/json" };
const invalid = /Capsule worker request failed\./;
const large = "x".repeat(16 * 1024);

test("HTTP adapter transports a real Capsule and omits clear transfer information", async (t) => {
  const worker = await createSolanaWorker({ seed: randomBytes(32), policy });
  t.after(() => worker.close());
  const challenge = randomBytes(32).toString("hex");
  const message = createTransferMessage({
    ...policy,
    format: "v0",
    lamports: "250000000",
    recentBlockhash,
  });
  const calls = [],
    bodies = [];
  const transport = capsuleHttpTransport({
    url: url + "/",
    fetch: async (address, init) => {
      calls.push(address);
      assert.equal(init.method, "POST");
      assert.equal(init.credentials, "omit");
      assert.equal(init.redirect, "error");
      assert.equal(init.cache, "no-store");
      assert.equal(init.referrerPolicy, "no-referrer");
      assert.ok(init.signal instanceof AbortSignal);
      assert.ok(init.body.length < 16384);
      bodies.push(init.body);
      const response = await handleCapsuleRequest(
        worker,
        new Request(address, init),
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("access-control-allow-origin"), null);
      bodies.push(await response.clone().text());
      return response;
    },
  });
  const input = { message, policy, challenge, workerPin: worker.fingerprint };
  const review = await reviewSolanaTransfer({ ...input, transport });
  assert.deepEqual(calls, [url + "/manifest", url + "/review"]);
  assert.equal(bodies[0], "{}");
  for (const value of [
    policy.sender,
    policy.recipient,
    policy.genesisHash,
    recentBlockhash,
    challenge,
    review.opening,
    Buffer.from(message).toString("base64"),
  ])
    assert.ok(bodies.every((body) => !body.includes(value)));
  assert.equal(
    (await inspectSolanaTransfer({ ...input, ...review })).transfer.lamports,
    "250000000",
  );
  const replay = new Request(url + "/review", {
    method: "POST",
    body: bodies[2],
    headers: jsonHeaders,
  });
  const rejected = await handleCapsuleRequest(worker, replay);
  assert.equal(rejected.status, 400);
  assert.deepEqual(await rejected.json(), {
    error: "Invalid Capsule request.",
  });
});

test("URLs require HTTPS or literal HTTP loopback and contain no credentials or parameters", () => {
  for (const base of [
    url,
    "http://[::1]:8000/a",
    "http://127.0.0.1:8787",
    "https://example.com/",
  ])
    assert.ok(capsuleHttpTransport({ url: base }));
  for (const base of [
    undefined,
    "/api",
    "file:///manifest",
    "http://localhost",
    "http://127.0.0.1.example.org/",
    "http://127.1",
    "http://[::2]",
    "http://example.com",
    "https://a:p@host.example",
    url + "?token=example",
    url + "#fragment",
    url + "\\foo",
    "https://a b",
  ])
    assert.throws(() => capsuleHttpTransport({ url: base }));
});

test("handler rejects wrong routes, oversized bodies, invalid JSON and malformed envelopes before dispatch", async () => {
  let calls = 0;
  const fail = () => {
    calls++;
    throw Error("sensitive");
  };
  const worker = { manifest: fail, review: fail };
  for (const [route, body, options = {}] of [
    ["unknown", "{}"],
    ["review/", "{}"],
    ["manifest?excess=1", "{}"],
    ["manifest", "{}", { method: "PUT" }],
    ["manifest", "{}", { headers: { "content-type": "text/plain" } }],
    [
      "manifest",
      "{}",
      { headers: { ...jsonHeaders, "content-length": "60000" } },
    ],
    ["manifest", " ".repeat(64) + "{}"],
    ["manifest", '{"other":true}'],
    ["manifest", Uint8Array.of(255)],
    ["manifest", "[1]"],
    ["manifest", "null"],
    ["review", "{}"],
    ["review", "{"],
    ["review", JSON.stringify({ manifest: {}, request: {}, extra: true })],
    ["review", JSON.stringify({ manifest: {}, request: { data: large } })],
  ]) {
    const req = new Request(url + "/" + route, {
      method: "POST",
      body,
      headers: jsonHeaders,
      ...options,
    });
    const res = await handleCapsuleRequest(worker, req);
    assert.ok(res.status >= 400);
    assert.deepEqual(await res.json(), { error: "Invalid Capsule request." });
  }
  assert.equal(calls, 0);
  const rejected = await handleCapsuleRequest(
    worker,
    new Request(url + "/manifest", {
      method: "POST",
      headers: jsonHeaders,
      body: "{}",
    }),
  );
  assert.deepEqual(await rejected.json(), {
    error: "Invalid Capsule request.",
  });
  assert.equal(calls, 1);
});

test("client caps both directions and rejects opaque errors without retries", async () => {
  const body = JSON.stringify({ message: "sensitive" });
  for (const reply of [
    () => {
      throw Error("sensitive");
    },
    () => new Response(body, { status: 500, headers: jsonHeaders }),
    () => new Response(body, { status: 302, headers: jsonHeaders }),
    () => new Response(body),
    () => new Response("[1]", { headers: jsonHeaders }),
    () => new Response("null", { headers: jsonHeaders }),
    () => new Response("not-json", { headers: jsonHeaders }),
    () => new Response(Uint8Array.of(255), { headers: jsonHeaders }),
    () =>
      new Response(body, {
        headers: { ...jsonHeaders, "content-length": "999999" },
      }),
    () =>
      new Response(JSON.stringify({ data: large }), {
        headers: { ...jsonHeaders, "content-length": "1" },
      }),
  ]) {
    let calls = 0;
    const transport = capsuleHttpTransport({
      url,
      fetch: async () => {
        calls++;
        return reply();
      },
    });
    await assert.rejects(transport.manifest(), {
      message: "Capsule worker request failed.",
    });
    assert.equal(calls, 1);
    await assert.rejects(
      transport.review({ manifest: {}, request: { large } }),
      invalid,
    );
    await assert.rejects(transport.review({ plaintext: "bad" }), invalid);
    assert.equal(calls, 1);
  }
});

test("response streaming is bounded even with no Content-Length", async () => {
  let cancelled = false;
  const transport = capsuleHttpTransport({
    url,
    fetch: async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"x":"'));
            controller.enqueue(new TextEncoder().encode(large));
          },
          cancel() {
            cancelled = true;
          },
        }),
        { headers: jsonHeaders },
      ),
  });
  await assert.rejects(transport.manifest(), invalid);
  assert.equal(cancelled, true);
});

test("deadline covers a stalled custom fetch and interrupted stream", async (t) => {
  let controller;
  t.mock.method(AbortSignal, "timeout", (ms) => {
    assert.equal(ms, 10000);
    controller = new AbortController();
    return controller.signal;
  });
  const hanging = capsuleHttpTransport({
    url,
    fetch: () => new Promise(() => {}),
  });
  const request = hanging.manifest();
  controller.abort();
  await assert.rejects(request, invalid);
  let cancelled = false;
  const stalling = capsuleHttpTransport({
    url,
    fetch: () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
        { headers: jsonHeaders },
      ),
  });
  const response = stalling.manifest();
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await assert.rejects(response, invalid);
  assert.equal(cancelled, true);
});
