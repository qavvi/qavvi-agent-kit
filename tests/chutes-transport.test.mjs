import { test } from "node:test";
import assert from "node:assert/strict";
import * as crypto from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { beginChutesExchange } from "../src/chutes-transport.mjs";

// All verifier results are synthetic. These tests exercise the codec after
// verification, not Intel/NVIDIA evidence, the provider service or its models.
const model = "example/Example-TEE";
const spki = crypto
  .generateKeyPairSync("rsa", { modulusLength: 2048 })
  .publicKey.export({ type: "spki", format: "der" });
const hash = (b) => crypto.createHash("sha256").update(b).digest();
function fixture(worker = ml_kem768.keygen()) {
  const target = {
    model,
    chuteId: crypto.randomUUID(),
    instanceId: crypto.randomUUID(),
    e2ePublicKey: Buffer.from(worker.publicKey).toString("base64"),
    invocationNonce: crypto.randomBytes(24).toString("base64url"),
    nonceExpiresAt: Math.floor(Date.now() / 1000) + 60,
  };
  const payload = {
    model,
    messages: [{ role: "user", content: "Private note to Zoë. 🌿" }],
    max_tokens: 500,
    stream: false,
  };
  const verified = (e, challenge) => ({
    model,
    chuteId: target.chuteId,
    instanceId: target.instanceId,
    challenge,
    spki,
    reportData: Buffer.concat([
      hash(challenge + target.e2ePublicKey),
      hash(spki),
    ]),
  });
  return { target, worker, payload, verified };
}

// Independent peer implementation following Chutes' Python reference. HKDF
// is expanded by hand for one SHA-256 block instead of using the codec's KDF.
function peerKey(ss, ct, info) {
  const prk = crypto
    .createHmac("sha256", ct.subarray(0, 16))
    .update(ss)
    .digest();
  return crypto
    .createHmac("sha256", prk)
    .update(info)
    .update(Buffer.from([1]))
    .digest();
}
function read(frame, decapsulate) {
  const key = peerKey(
    decapsulate(frame.subarray(0, 1088)),
    frame,
    "e2e-req-v1",
  );
  const d = crypto.createDecipheriv(
    "chacha20-poly1305",
    key,
    frame.subarray(1088, 1100),
    { authTagLength: 16 },
  );
  d.setAuthTag(frame.subarray(-16));
  return JSON.parse(
    gunzipSync(
      Buffer.concat([d.update(frame.subarray(1100, -16)), d.final()]),
    ).toString(),
  );
}
function reply(text = "Local reply") {
  return {
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: text },
        finish_reason: "stop",
      },
    ],
  };
}
function seal(pk, data = reply(), native = false, info = "e2e-resp-v1") {
  let ct, ss;
  if (native) {
    const spkiPrefix = Buffer.from(
      "308204b2300b0609608648016503040402038204a100",
      "hex",
    );
    const key = crypto.createPublicKey({
      type: "spki",
      format: "der",
      key: Buffer.concat([spkiPrefix, pk]),
    });
    ({ ciphertext: ct, sharedKey: ss } = crypto.encapsulate(key));
  } else {
    ({ cipherText: ct, sharedSecret: ss } = ml_kem768.encapsulate(pk));
  }
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv(
    "chacha20-poly1305",
    peerKey(ss, ct, info),
    nonce,
    { authTagLength: 16 },
  );
  return Buffer.concat([
    ct,
    nonce,
    c.update(gzipSync(JSON.stringify(data))),
    c.final(),
    c.getAuthTag(),
  ]);
}
async function run(native = false) {
  const pair = native && crypto.generateKeyPairSync("ml-kem-768");
  const f = fixture(
    pair
      ? {
          publicKey: pair.publicKey
            .export({ type: "spki", format: "der" })
            .subarray(-1184),
        }
      : undefined,
  );
  const session = beginChutesExchange(f.target, f.verified);
  assert.match(session.challenge, /^[a-f0-9]{64}$/);
  const exchange = await session.seal(f.payload, {});
  assert.equal(exchange.method, "POST");
  assert.equal(exchange.path, "/e2e/invoke");
  assert.deepEqual(exchange.headers, {
    "X-Chute-Id": f.target.chuteId,
    "X-Instance-Id": f.target.instanceId,
    "X-E2E-Nonce": f.target.invocationNonce,
    "X-E2E-Stream": "false",
    "X-E2E-Path": "/v1/chat/completions",
    "Content-Type": "application/octet-stream",
  });
  assert.ok(Object.isFrozen(exchange.headers));
  assert.equal(exchange.body.includes("Private note"), false);
  const { e2e_response_pk, ...payload } = read(exchange.body, (ct) =>
    native
      ? crypto.decapsulate(pair.privateKey, ct)
      : ml_kem768.decapsulate(ct, f.worker.secretKey),
  );
  assert.deepEqual(payload, f.payload);
  assert.notEqual(e2e_response_pk, f.target.e2ePublicKey);
  const pk = Buffer.from(e2e_response_pk, "base64");
  assert.equal(pk.length, 1184);
  return { exchange, pk };
}
test("non-stream Chutes binary request and one-shot authenticated response", async () => {
  const { exchange, pk } = await run();
  const response = seal(pk);
  assert.deepEqual(exchange.open(200, response), {
    model,
    text: "Local reply",
    finishReason: "stop",
  });
  assert.throws(() => exchange.open(200, response));
});
test(
  "independent OpenSSL ML-KEM-768 peer can read and answer",
  { skip: !crypto.encapsulate && "Requires native ML-KEM (Node 24+)" },
  async () => {
    const { exchange, pk } = await run(true);
    assert.equal(
      exchange.open(200, seal(pk, reply(), true)).text,
      "Local reply",
    );
  },
);
test("rejects wrong key binding, SPKI, instance, model, challenge and unverified evidence", async () => {
  const change = [
    (x) => ({ ...x, model: "other" }),
    (x) => ({ ...x, chuteId: crypto.randomUUID() }),
    (x) => ({ ...x, instanceId: crypto.randomUUID() }),
    (x) => ({ ...x, challenge: "0".repeat(64) }),
    (x) => ({ ...x, reportData: Buffer.alloc(32) }),
    (x) => {
      x.reportData[0] ^= 1;
      return x;
    },
    (x) => {
      x.reportData[63] ^= 1;
      return x;
    },
    (x) => ({ ...x, spki: Buffer.concat([x.spki, Buffer.of(0)]) }),
    () => false,
    () => {
      throw Error("sensitive details");
    },
  ];
  for (const mutate of change) {
    const f = fixture();
    const session = beginChutesExchange(f.target, (...args) =>
      mutate(f.verified(...args)),
    );
    await assert.rejects(
      session.seal(f.payload, {}),
      /^Error: Rejected Chutes request\.$/,
    );
    await assert.rejects(session.seal(f.payload, {}));
  }
  const f = fixture();
  assert.throws(() => beginChutesExchange(f.target, null));
  for (const bad of [
    { nonceExpiresAt: 0 },
    { invocationNonce: "invalid" },
    { instanceId: "bad" },
    { e2ePublicKey: f.target.e2ePublicKey + "\n" },
  ])
    assert.throws(() =>
      beginChutesExchange({ ...f.target, ...bad }, f.verified),
    );
  const wrong = fixture();
  await assert.rejects(
    beginChutesExchange(
      { ...f.target, e2ePublicKey: wrong.target.e2ePublicKey },
      f.verified,
    ).seal(f.payload, {}),
  );
});
test("no streaming, alternate model, hidden response key, tool payload or empty request", async () => {
  for (const invalid of [
    { stream: true },
    { model: "other" },
    { e2e_response_pk: "bad" },
    { tools: [] },
    { messages: [] },
    { max_tokens: 0 },
  ]) {
    const f = fixture();
    await assert.rejects(
      beginChutesExchange(f.target, f.verified).seal(
        { ...f.payload, ...invalid },
        {},
      ),
    );
  }
});
test("approval and discovery values stay pinned through async verification, with no nonce reuse", async () => {
  const f = fixture(),
    original = structuredClone(f.payload);
  const approved = { ...f.target };
  const session = beginChutesExchange(f.target, f.verified);
  const pending = session.seal(f.payload, {});
  f.payload.messages[0].content = "swapped";
  f.target.instanceId = crypto.randomUUID();
  assert.throws(() => beginChutesExchange(approved, f.verified));
  await assert.rejects(session.seal(f.payload, {}));
  const exchange = await pending;
  assert.equal(exchange.headers["X-Instance-Id"], approved.instanceId);
  assert.deepEqual(
    read(exchange.body, (ct) => ml_kem768.decapsulate(ct, f.worker.secretKey))
      .messages,
    original.messages,
  );
  exchange.destroy();
  assert.throws(() => exchange.open(200, Buffer.alloc(1200)));
});
test("attestation cannot outlive the discovery token", async (t) => {
  const f = fixture();
  const session = beginChutesExchange(f.target, (...args) => {
    t.mock.method(Date, "now", () => f.target.nonceExpiresAt * 1000);
    return f.verified(...args);
  });
  await assert.rejects(session.seal(f.payload, {}));
});
test("replies must authenticate once under the right key and direction and fit the text policy", async () => {
  const a = await run();
  const other = seal(a.pk);
  a.exchange.destroy();
  for (const bad of [
    () => other,
    (pk) => seal(pk, reply(), false, "e2e-req-v1"),
    (pk) => seal(pk, { ...reply(), model: "wrong" }),
    (pk) => seal(pk, reply("")),
    (pk) => seal(pk, reply("x".repeat(1024 * 1024))),
    (pk) => Buffer.from(JSON.stringify(reply())),
    (pk) => seal(pk).subarray(0, -1),
    ...[0, 1088, 1100, -1].map((i) => (pk) => {
      const b = seal(pk);
      b[i < 0 ? b.length - 1 : i] ^= 1;
      return b;
    }),
  ]) {
    const { exchange, pk } = await run();
    assert.throws(() => exchange.open(200, bad(pk)), /Rejected Chutes reply/);
    assert.throws(() => exchange.open(200, seal(pk)));
  }
  const { exchange, pk } = await run();
  assert.throws(() => exchange.open(503, seal(pk)));
});
