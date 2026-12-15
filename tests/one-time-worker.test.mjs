import test from "node:test";
import assert from "node:assert/strict";
import {
  createWorker, createOneTimeWorker, closeOneTimeWorker, makeManifest,
  sealRequest, openRequest, sealResponse, openResponse, verifyEvidence,
} from "../shared/sealed.js";

const seed = crypto.getRandomValues(new Uint8Array(32));
const route = { mode: "private-worker", model: "test/qwen" };
const question = { messages: [{ role: "user", content: "synthetic question" }] };
const answer = { text: "synthetic answer" };
const allow = () => true;
const flip = s => (s[0] === "A" ? "B" : "A") + s.slice(1);

async function start(t) {
  const worker = await createOneTimeWorker(seed);
  t.after(() => closeOneTimeWorker(worker));
  const manifest = await makeManifest(worker, route);
  const { request, session } = await sealRequest(manifest, worker.fingerprint, question);
  return { worker, manifest, request, session };
}

test("fresh private manifests reuse only the pinned identity and keep encrypted receipts verifiable", async (t) => {
  const { worker, manifest, request, session } = await start(t);
  const next = await makeManifest(worker, route);
  const legacy = await createWorker(seed);
  assert.deepEqual(worker, { fingerprint: legacy.fingerprint });
  assert.ok(Object.isFrozen(worker));
  assert.equal(manifest.signingKey, next.signingKey);
  assert.notEqual(manifest.kemKey, next.kemKey);
  const opened = await openRequest(worker, manifest, request, allow);
  assert.deepEqual(opened.payload, question);
  const reply = await sealResponse(opened.session, answer);
  const { payload, evidence } = await openResponse(session, reply);
  assert.deepEqual(payload, answer);
  assert.equal(evidence.receipt.mode, route.mode);
  assert.doesNotMatch(JSON.stringify({ manifest, request, reply }), /synthetic/);
  await assert.rejects(openRequest(worker, manifest, request, allow));
  const nextRequest = await sealRequest(next, worker.fingerprint, question);
  await openRequest(worker, next, nextRequest.request, allow);
  closeOneTimeWorker(worker);
  assert.equal(await verifyEvidence(evidence, worker.fingerprint), true);
});

test("static workers, different modes and restarted copies cannot open private requests", async (t) => {
  const { worker, manifest, request } = await start(t);
  const legacy = await createWorker(seed);
  const copy = await createOneTimeWorker(seed.slice());
  t.after(() => closeOneTimeWorker(copy));
  assert.equal(copy.fingerprint, worker.fingerprint);
  await assert.rejects(createOneTimeWorker(new Uint8Array(12)));
  await assert.rejects(makeManifest(legacy, route));
  for (const mode of ["self-hosted", "qavvi-gateway", "qavvi-zdr", "private-worker-v0"])
    await assert.rejects(makeManifest(worker, { ...route, mode }));
  const old = await makeManifest(legacy, { ...route, mode: "self-hosted" });
  assert.notEqual(old.kemKey, manifest.kemKey);
  const oldEnvelope = await sealRequest(old, legacy.fingerprint, question);
  await assert.rejects(openRequest(worker, old, oldEnvelope.request, allow));
  await assert.rejects(openRequest(legacy, manifest, request, allow));
  await assert.rejects(openRequest(copy, manifest, request, allow));
  closeOneTimeWorker(worker);
  await assert.rejects(openRequest(copy, manifest, request, allow));
});

test("tampering cannot consume a manifest or invoke the claim handler", async (t) => {
  const { worker, manifest, request } = await start(t);
  let claims = 0;
  const consume = () => { claims++; return true; };
  for (const field of ["ciphertext", "iv", "encapsulation", "manifestHash", "id"])
    await assert.rejects(openRequest(worker, manifest,
      { ...request, [field]: flip(request[field]) }, consume));
  await assert.rejects(openRequest(worker, { ...manifest, model: "other" }, request, consume));
  await assert.rejects(openRequest(worker, { ...manifest, signature: flip(manifest.signature) }, request, consume));
  assert.equal(claims, 0);
  await assert.rejects(openRequest(worker, manifest, request, () => false));
  await assert.rejects(openRequest(worker, manifest, request, async () => { throw Error("unavailable"); }));
  assert.deepEqual((await openRequest(worker, manifest, request, consume)).payload, question);
  assert.equal(claims, 1);
});

test("one grant allows a single valid envelope even across distinct concurrent IDs", async (t) => {
  const { worker, manifest, request } = await start(t);
  const second = await sealRequest(manifest, worker.fingerprint, question);
  assert.notEqual(request.id, second.request.id);
  const ids = [];
  let release;
  const blocker = new Promise(resolve => { release = resolve; });
  const claim = async (id) => {
    ids.push(id);
    await blocker;
    return true;
  };
  const pending = [request, second.request, request].map(r => openRequest(worker, manifest, r, claim));
  // An overlapping attempt must be rejected even before the storage call finishes.
  const firstResult = await Promise.race(pending).catch(() => "rejected");
  release();
  assert.equal(firstResult, "rejected");
  const results = await Promise.allSettled(pending);
  assert.equal(results.filter(x => x.status === "fulfilled").length, 1);
  assert.equal(ids.length, 1);
  for (const candidate of [request, second.request])
    await assert.rejects(openRequest(worker, manifest, candidate, allow));
});

test("shutdown invalidates outstanding grants, pending claims and unsigned replies", async (t) => {
  const { worker, manifest, request } = await start(t);
  const first = await makeManifest(worker, route);
  const other = await sealRequest(first, worker.fingerprint, question);
  const opened = await openRequest(worker, first, other.request, allow);
  const unused = await makeManifest(worker, route);
  const pending = await sealRequest(unused, worker.fingerprint, question);
  await assert.rejects(openRequest(worker, manifest, request, async () => {
    closeOneTimeWorker(worker);
    return true;
  }));
  closeOneTimeWorker(worker);
  await assert.rejects(makeManifest(worker, route));
  await assert.rejects(openRequest(worker, unused, pending.request, allow));
  await assert.rejects(sealResponse(opened.session, answer));
});

test("outstanding grants are bounded, reclaimed on use and erased by the expiry timer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { worker, manifest, request } = await start(t);
  const spare = await makeManifest(worker, route);
  const other = await sealRequest(spare, worker.fingerprint, question);
  for (let i = 2; i < 64; i++) await makeManifest(worker, route);
  await assert.rejects(makeManifest(worker, route), /Too many/);
  await openRequest(worker, manifest, request, allow);
  await makeManifest(worker, route);
  await assert.rejects(makeManifest(worker, route), /Too many/);
  // Advance timers only. The signed manifest is still current according to
  // the wall clock, so this exercises key removal independently of expiry.
  t.mock.timers.tick(300001);
  await assert.rejects(openRequest(worker, spare, other.request, allow), /manifest unavailable/);
  await makeManifest(worker, route);
});
