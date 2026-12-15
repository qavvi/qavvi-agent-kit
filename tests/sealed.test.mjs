import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  createWorker, makeManifest, verifyManifest, sealRequest, openRequest,
  sealResponse, openResponse, verifyEvidence,
} from "../src/sealed.mjs";

const seed = crypto.getRandomValues(new Uint8Array(32));
const worker = await createWorker(seed);
const pin = worker.fingerprint;
const route = { mode: "qavvi-gateway", model: "provider/model-v1.1" };
const prompt = { messages: [{ role: "user", content: "private question 🍰" }] };
const answer = { content: "private answer 🍰" };
const transport = (o) => JSON.parse(JSON.stringify(o));
const flip = (s) => (s[0] === "a" ? "b" : "a") + s.slice(1);
const allow = () => true;
async function start() {
  const manifest = await makeManifest(worker, route);
  return { manifest, ...await sealRequest(manifest, pin, prompt) };
}
async function exchange() {
  const client = await start();
  const server = await openRequest(worker, client.manifest, client.request, allow);
  return { ...client, reply: await sealResponse(server.session, answer) };
}

test("separate processes with one seed sign, encrypt, and authenticate a single exchange", async () => {
  const { manifest, request, session } = await start();
  const server = await createWorker(seed.slice());
  assert.equal(server.fingerprint, pin);
  assert.equal(createHash("sha256").update(Buffer.from(manifest.signingKey, "base64")).digest("hex"), pin);
  assert.equal(await verifyManifest(manifest, pin), true);
  const opened = await openRequest(server, transport(manifest), transport(request), (id, expiry) => {
    assert.equal(id, request.id);
    assert.equal(expiry, request.expiresAt);
    return true;
  });
  assert.deepEqual(opened.payload, prompt);
  const reply = await sealResponse(opened.session, answer);
  const { payload, evidence } = await openResponse(session, transport(reply));
  assert.deepEqual(payload, answer);
  assert.equal(await verifyEvidence(transport(evidence), pin), true);
  assert.equal(JSON.stringify(session), "{}");
  assert.equal(JSON.stringify(server), JSON.stringify({ fingerprint: pin }));
  assert.doesNotMatch(JSON.stringify({ manifest, request, reply }), /private question|private answer/);
  assert.doesNotMatch(JSON.stringify(evidence), /ciphertext|encapsulation|messages|content/);
  await assert.rejects(sealResponse(opened.session, answer), /already used/);
  await assert.rejects(openResponse(session, reply), /already used/);
});

test("exact field sets and trusted signing fingerprints prevent substitutions", async () => {
  const other = await createWorker(crypto.getRandomValues(new Uint8Array(32)));
  const { manifest, request } = await start();
  for (const wrong of [undefined, "", pin.toUpperCase(), other.fingerprint])
    await assert.rejects(sealRequest(manifest, wrong, prompt));
  await assert.rejects(openRequest(other, manifest, request, allow));
  for (const change of [
    { unknown: true }, { mode: "self-hosted" }, { model: "other/model" },
    { kemKey: flip(manifest.kemKey) }, { signingKey: flip(manifest.signingKey) },
    { signature: flip(manifest.signature) }, { fingerprint: other.fingerprint },
    { version: "qavvi-sealed-v0" }, { expiresAt: manifest.expiresAt + 1 },
  ]) await assert.rejects(verifyManifest({ ...manifest, ...change }, pin));
  const reordered = Object.fromEntries(Object.entries(manifest).reverse());
  assert.equal(await verifyManifest(reordered, pin), true);
  await assert.rejects(createWorker(new Uint8Array(1)));
  await assert.rejects(makeManifest(worker, { ...route, model: "invalid model" }));
});

test("tampered messages cannot reach the replay claim or inference step", async () => {
  const { manifest, request } = await start();
  let claims = 0;
  for (const change of [
    { extra: true }, { id: flip(request.id) }, { version: "v0" }, { iv: flip(request.iv) },
    { manifestHash: flip(request.manifestHash) }, { mode: "self-hosted" }, { model: "other/model" },
    { encapsulation: flip(request.encapsulation) }, { ciphertext: flip(request.ciphertext) },
    { ciphertext: request.ciphertext + " " }, { expiresAt: request.expiresAt + 1000 },
  ]) {
    await assert.rejects(openRequest(worker, manifest, { ...request, ...change }, () => { claims++; return true; }));
  }
  assert.equal(claims, 0);
  await assert.rejects(sealRequest(manifest, pin, "a".repeat(65_536)));
});

test("concurrent duplicates yield one claim, replay storage failure blocks, and fresh sends differ", async () => {
  const { manifest, request } = await start();
  const second = await sealRequest(manifest, pin, prompt);
  for (const field of ["id", "ciphertext", "iv", "encapsulation"]) assert.notEqual(second.request[field], request[field]);
  const used = new Set();
  const claim = async (id) => {
    if (used.has(id)) return false;
    used.add(id);
    return true;
  };
  const replies = await Promise.allSettled([1, 2].map(() => openRequest(worker, manifest, request, claim)));
  assert.deepEqual(replies.map(r => r.status).sort(), ["fulfilled", "rejected"]);
  await assert.rejects(openRequest(worker, manifest, request, undefined));
  await assert.rejects(openRequest(worker, manifest, request, () => "true"));
  await assert.rejects(openRequest(worker, manifest, request, async () => { throw Error("storage failure"); }));
});

test("a receipt binds the signed manifest, encrypted request and encrypted response", async () => {
  const { manifest, request, session, reply } = await exchange();
  const evidence = { manifest, receipt: reply.receipt };
  const { receipt, ...encrypted } = reply;
  for (const [label, obj, expected] of [
    ["manifest", manifest, receipt.manifestHash],
    ["request", request, receipt.requestHash],
    ["response", encrypted, receipt.responseHash],
  ]) {
    const canonical = "qavvi-sealed-v1/" + label + "\n" + JSON.stringify(obj, Object.keys(obj).sort());
    assert.equal(createHash("sha256").update(canonical).digest("hex"), expected);
  }
  await assert.rejects(verifyEvidence(evidence, flip(pin)));
  await assert.rejects(verifyEvidence({ ...evidence, payload: prompt }, pin));
  for (const field of ["id", "mode", "model", "requestHash", "responseHash", "manifestHash", "signature"]) {
    const altered = { ...receipt, [field]: flip(receipt[field]) };
    await assert.rejects(verifyEvidence({ manifest, receipt: altered }, pin));
  }
  await assert.rejects(openResponse(session, { ...reply, ciphertext: flip(reply.ciphertext) }));
  await assert.rejects(openResponse(session, reply), /already used/);
  const second = await exchange();
  await assert.rejects(openResponse(second.session, reply));
  const third = await exchange();
  await assert.rejects(openResponse(third.session, { ...third.reply, receipt }));
});

test("expiry blocks new requests and late answers while archived receipts remain verifiable", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const first = await exchange();
  const second = await start();
  const opened = await openRequest(worker, second.manifest, second.request, allow);
  now = second.request.expiresAt;
  await assert.rejects(openRequest(worker, second.manifest, second.request, allow));
  const graceReply = await sealResponse(opened.session, answer);
  assert.deepEqual((await openResponse(second.session, graceReply)).payload, answer);
  now = first.manifest.expiresAt + 1;
  await assert.rejects(openResponse(first.session, first.reply), /expired/);
  await assert.rejects(verifyManifest(first.manifest, pin));
  await assert.rejects(sealRequest(first.manifest, pin, prompt));
  assert.equal(await verifyEvidence({ manifest: first.manifest, receipt: first.reply.receipt }, pin), true);
});
