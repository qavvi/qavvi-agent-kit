import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { pairWorker } from "../shared/paired-client.js";
import {
  createWorker,
  createOneTimeWorker,
  closeOneTimeWorker,
  makeManifest,
  openRequest,
  sealResponse,
  verifyEvidence,
} from "../shared/sealed.js";

const model = "local/qwen:small";
const mode = "private-worker";
const first = "Confidential draft for Ada: café lease.";
const second = "Independent message about a budget.";
const answer = "Synthetic reply only visible to the client.";
const flip = (s) => (s[0] === "a" ? "b" : "a") + s.slice(1);
const abort = { name: "AbortError" };

// Only the HTTP boundary is mocked. Use real KEMs, signatures and AEAD.
// Verify the wire HMAC independently with Node's implementation.
async function fixture(t) {
  const seed = randomBytes(32);
  const worker = await createOneTimeWorker(seed);
  const secret = randomBytes(32);
  const pairing = [
    "qavvi-pair-v1",
    worker.fingerprint,
    secret.toString("hex"),
    model,
  ].join(":");
  const seen = new Set(),
    calls = [],
    inputs = [],
    manifests = [],
    replies = [];
  const hooks = {};
  let requestError;
  t.after(() => {
    closeOneTimeWorker(worker);
    secret.fill(0);
    // A negative test may expect ask() to reject. A malformed request or
    // unexpected fallback must still fail the test even in that case.
    if (requestError) throw requestError;
  });
  t.mock.method(globalThis, "fetch", async (url, options) => {
    try {
      const { method, headers, body } = options;
      calls.push(method);
      assert.ok(method === "GET" || method === "POST");
      const path =
        method === "GET"
          ? "/api/sealed/v1/manifest?model=local%2Fqwen%3Asmall"
          : "/api/sealed/v1/completions";
      assert.ok(
        url === "http://127.0.0.1:8789" + path,
        "unexpected destination",
      );
      assert.equal(options.redirect, "error");
      assert.equal(options.cache, "no-store");
      assert.equal(options.credentials, "omit");
      assert.equal(options.referrerPolicy, "no-referrer");
      assert.ok(options.signal instanceof AbortSignal);
      assert.ok(!options.signal.aborted);
      const wire = JSON.stringify({ url, options });
      for (const text of [
        first,
        second,
        answer,
        secret.toString("hex"),
        pairing,
      ])
        assert.ok(
          !wire.includes(text),
          "plaintext or pairing material in a request",
        );
      const auth = /^Qavvi ([a-f0-9]{64})\.([a-f0-9]{64})$/.exec(
        headers.Authorization,
      );
      assert.ok(auth);
      const [, nonce, mac] = auth;
      assert.ok(!seen.has(nonce));
      seen.add(nonce);
      const expected = createHmac("sha256", secret)
        .update("qavvi-pair-v1\n" + nonce + "\n" + method + "\n" + path + "\n")
        .update(body ?? "")
        .digest("hex");
      assert.ok(
        mac === expected,
        "bad HMAC over path, method, nonce or request bytes",
      );
      if (hooks.response) return hooks.response(method);
      if (method === "GET") {
        assert.equal(body, undefined);
        const manifest = await (hooks.issue?.() ??
          makeManifest(worker, { mode, model }));
        manifests.push(manifest);
        return Response.json(manifest);
      }

      assert.equal(headers["Content-Type"], "application/json");
      const envelope = JSON.parse(body);
      assert.deepEqual(Object.keys(envelope).sort(), ["manifest", "request"]);
      const { payload, session } = await openRequest(
        worker,
        envelope.manifest,
        envelope.request,
        () => true,
      );
      inputs.push(payload);
      const response = {
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: answer },
            finish_reason: "stop",
          },
        ],
      };
      const reply = await sealResponse(
        session,
        hooks.payload?.(response) ?? response,
      );
      replies.push(reply);
      return Response.json(hooks.reply?.(reply) ?? reply);
    } catch (error) {
      requestError = error;
      throw error;
    }
  });
  return { pairing, worker, seed, calls, inputs, manifests, replies, hooks };
}

test("each question uses a new authenticated grant, carries no prior turn and returns verifiable evidence", async (t) => {
  const f = await fixture(t);
  const client = await pairWorker(f.pairing);
  assert.equal(client.fingerprint, f.worker.fingerprint);
  assert.equal(client.model, model);
  assert.ok(Object.isFrozen(client));
  assert.deepEqual(JSON.parse(JSON.stringify(client)), {
    model,
    fingerprint: f.worker.fingerprint,
  });
  const progress = [];
  for (const text of [first, second]) {
    const result = await client.ask(text, undefined, (label) =>
      progress.push(label),
    );
    assert.equal(result.answer, answer);
    assert.equal(
      await verifyEvidence(result.evidence, f.worker.fingerprint),
      true,
    );
    assert.equal(result.evidence.receipt.mode, mode);
    assert.equal(result.evidence.receipt.model, model);
    const record = JSON.stringify({ evidence: result.evidence, progress });
    for (const secret of [first, second, answer, f.pairing.split(":")[2]])
      assert.ok(!record.includes(secret));
  }
  assert.deepEqual(f.calls, ["GET", "POST", "GET", "POST"]);
  assert.notEqual(f.manifests[0].kemKey, f.manifests[1].kemKey);
  assert.deepEqual(
    f.inputs,
    [first, second].map((content) => ({
      messages: [{ role: "user", content }],
      max_tokens: 1024,
    })),
  );
});

test("malformed pairs fail before fetch and unsafe messages never reach inference", async (t) => {
  const f = await fixture(t);
  for (const value of [
    null,
    {},
    "",
    f.pairing + "\n",
    f.pairing.replace("v1:", "v2:"),
    f.pairing.replace(model, "a?target=external"),
    f.pairing.replace(model, "x".repeat(129)),
  ])
    await assert.rejects(pairWorker(value), /pairing file/);
  assert.deepEqual(f.calls, []);
  const client = await pairWorker(f.pairing);
  for (const value of [
    "",
    null,
    "\0",
    "\ud800",
    "<|stop|>",
    f.pairing,
    f.pairing.split(":")[2],
    "a".repeat(12001),
  ])
    await assert.rejects(client.ask(value), /Shorten/);
  assert.deepEqual(f.calls, ["GET"]);
});

test("reject substituted signer, invalid signature, model swap and signed downgrade before a prompt leaves", async (t) => {
  const f = await fixture(t);
  const wrong = f.pairing.replace(
    f.worker.fingerprint,
    flip(f.worker.fingerprint),
  );
  await assert.rejects(pairWorker(wrong), /fingerprint/);
  f.hooks.issue = async () => {
    const manifest = await makeManifest(f.worker, { mode, model });
    return { ...manifest, signature: flip(manifest.signature) };
  };
  await assert.rejects(pairWorker(f.pairing));
  f.hooks.issue = () => makeManifest(f.worker, { mode, model: "other" });
  await assert.rejects(pairWorker(f.pairing), /Unexpected/);
  const legacy = await createWorker(f.seed);
  f.hooks.issue = () => makeManifest(legacy, { mode: "self-hosted", model });
  await assert.rejects(pairWorker(f.pairing), /Unexpected/);
  assert.deepEqual(f.calls, ["GET", "GET", "GET", "GET"]);
});

test("a previously used manifest or an unpinned replacement cannot authorize another send", async (t) => {
  const f = await fixture(t);
  const client = await pairWorker(f.pairing);
  await client.ask(first);
  f.hooks.issue = () => f.manifests[0];
  await assert.rejects(client.ask(second), /Unexpected/);
  const other = await createOneTimeWorker(randomBytes(32));
  t.after(() => closeOneTimeWorker(other));
  f.hooks.issue = () => makeManifest(other, { mode, model });
  await assert.rejects(client.ask(second), /fingerprint/);
  assert.deepEqual(f.calls, ["GET", "POST", "GET", "GET"]);
  assert.equal(f.inputs.length, 1);
});

test("discard swapped replies, ciphertext edits, bad signatures and signed answers for another model", async (t) => {
  const f = await fixture(t);
  const client = await pairWorker(f.pairing);
  await client.ask(first);
  for (const alter of [
    () => f.replies[0],
    (r) => ({ ...r, ciphertext: flip(r.ciphertext) }),
    (r) => ({
      ...r,
      receipt: { ...r.receipt, signature: flip(r.receipt.signature) },
    }),
  ]) {
    f.hooks.reply = alter;
    await assert.rejects(client.ask(second));
  }
  delete f.hooks.reply;
  f.hooks.payload = (response) => ({ ...response, model: "unexpected" });
  await assert.rejects(client.ask(second), /Invalid reply/);
  assert.deepEqual(f.calls, Array(5).fill(["GET", "POST"]).flat());
});

test("rejected, malformed, oversized or redirected responses end the attempt without a fallback", async (t) => {
  const f = await fixture(t);
  for (const reply of [
    () =>
      new Response(null, {
        status: 307,
        headers: { location: "https://invalid.example/" },
      }),
    () => new Response("bad payload", { status: 503 }),
    () => new Response("not JSON"),
    () => Response.json("a".repeat(16385)),
  ]) {
    f.hooks.response = reply;
    await assert.rejects(pairWorker(f.pairing));
  }
  delete f.hooks.response;
  const client = await pairWorker(f.pairing);
  f.hooks.response = () =>
    Response.json({ error: "unavailable" }, { status: 503 });
  await assert.rejects(client.ask(first), /did not accept/);
  assert.deepEqual(f.calls, ["GET", "GET", "GET", "GET", "GET", "POST"]);
});

test("cancellation during encryption prevents dispatch, and disconnection is final", async (t) => {
  const f = await fixture(t);
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(pairWorker(f.pairing, pre.signal), abort);
  assert.deepEqual(f.calls, []);
  const client = await pairWorker(f.pairing);
  await assert.rejects(client.ask(first, pre.signal), abort);
  const during = new AbortController();
  let step = 0;
  await assert.rejects(
    client.ask(first, during.signal, () => {
      if (++step === 2) during.abort();
    }),
    abort,
  );
  client.disconnect();
  await assert.rejects(client.ask(second), /Unavailable/);
  assert.deepEqual(f.calls, ["GET"]);
});

test("a concurrent request and a late valid reply after disconnect are both refused", async (t) => {
  const f = await fixture(t);
  const client = await pairWorker(f.pairing);
  f.hooks.reply = (reply) => {
    client.disconnect();
    return reply;
  };
  const pending = client.ask(first);
  await assert.rejects(client.ask(second), /Unavailable/);
  await assert.rejects(pending, abort);
  assert.deepEqual(f.calls, ["GET", "POST"]);
});

test("an app supplies the exact turns for one sealed inference request", async (t) => {
  const f = await fixture(t);
  const client = await pairWorker(f.pairing);
  const payload = {
    messages: [
      { role: "system", content: "Use a short answer." },
      { role: "user", content: first },
      { role: "assistant", content: answer },
      { role: "user", content: second },
    ],
    max_tokens: 128,
  };
  const expected = structuredClone(payload);
  const pending = client.complete(payload);
  payload.messages[0].content = "Changed after approval.";
  const result = await pending;
  assert.deepEqual(f.inputs, [expected]);
  assert.equal(result.finish, "stop");
  assert.equal(await verifyEvidence(result.evidence, client.fingerprint), true);
  for (const item of [
    { ...payload, max_tokens: 2049 },
    { ...payload, temperature: 0.1 },
    { ...payload, messages: [] },
    { ...payload, messages: Array(18).fill(payload.messages[0]) },
    { ...payload, messages: [{ role: "tool", content: first }] },
    {
      ...payload,
      messages: [{ role: "system", content: f.pairing }, ...payload.messages],
    },
    { ...payload, messages: [{ role: "user", content: first, unknown: 1 }] },
  ])
    await assert.rejects(client.complete(item));
  assert.deepEqual(f.calls, ["GET", "POST"]);
  client.disconnect();
});
