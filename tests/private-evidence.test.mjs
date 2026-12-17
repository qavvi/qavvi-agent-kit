import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import { privatize } from "../shared/private-mask.js";
import { gatewayMode, privateModels } from "../shared/private-models.js";
import {
  createWorker, makeManifest, openRequest, openResponse, sealRequest, sealResponse,
} from "../shared/sealed.js";
import { QAVVI_WORKER_PIN } from "../src/sealed-client.mjs";
import { checkReceipt, gatewayPin, requestSealed } from "../src/sealed/client.js";

const worker = await createWorker(crypto.getRandomValues(new Uint8Array(32)));
const pin = worker.fingerprint;
const user = (content) => ({ role: "user", content });
const model = "anthropic/claude-sonnet-4.6";
const mode = "qavvi-zdr";

test("published SHA-256 digests match all reference sources", async () => {
  const read = (path) => readFile(new URL("../" + path, import.meta.url));
  const lines = String(await read("docs/private-inference.sha256")).trim().split("\n");
  const files = [
    "shared/entities.js", "shared/private-mask.js", "shared/private-models.js",
    "shared/prompt-guard.js", "shared/sealed.js",
    "shared/paired-client.js", "cli/private-worker.mjs", "cli/paired-call.mjs",
    "cli/pair-file.mjs", "cli/paired-relay.mjs", "src/relay/http.mjs", "src/relay/key.mjs",
    "src/near-direct.mjs", "src/relay/hybrid-tls.mjs", "cli/near-direct.mjs",
    "examples/self-hosted/worker.mjs", "src/chutes-transport.mjs",
    "src/sealed/client.js", "src/relay/chat.mjs", "src/relay/confidential.mjs", "src/relay/wire.mjs", "src/confidential.mjs",
    "review/src/confidential/managed.ts", "review/src/confidential/pins.js",
    "review/src/confidential/receipt.js", "review/src/confidential/route.js",
    "review/src/assistant/local-models.js", "review/src/assistant/device-extras.js",
    "review/shared/gpu-models.js", "review/shared/gpu-image.js", "cli/verify-gpu-receipt.mjs",
  ];
  const expected = await Promise.all(files.map(async (file) =>
    createHash("sha256").update(await read(file)).digest("hex") + "  " + file));
  assert.deepEqual(lines, expected);
});

test("local review catches synthetic identifiers and exposes an unrecognized code phrase", (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network access"));
  const personal = user("Janet Example lives at 100 Example Road. DOB: January 5, 1900.");
  const numbers = ["4111 1111 1111 1111", "XF123456", "12345678"];
  const financial = user("Card " + numbers[0] + ". Passport " + numbers[1] + ". Account " + numbers[2] + ".");
  const phrase = "purple hammer";
  const note = user("the handoff is marked " + phrase + ".");
  const review = privatize([personal, financial, note], [], numbers);
  assert.equal(review.messages[0].content, "[NAME_1] lives at [ADDRESS_1]. DOB: [DOB_1].");
  assert.equal(review.restore(review.messages[0].content), personal.content);
  assert.equal(review.messages[1].content, "Card [CARD_1]. Passport [IDENTIFIER_1]. Account [ACCOUNT_1].");
  assert.equal(review.restore(review.messages[1].content), review.messages[1].content);
  for (const number of numbers) assert(!JSON.stringify(review).includes(number));
  // A secret can look like ordinary text. Review and mark it before sending.
  assert.equal(review.messages[2].content, note.content);
  assert.equal(privatize([note], [phrase]).messages[0].content, "the handoff is marked [CUSTOM_1].");
  assert.equal(fetch.mock.callCount(), 0);
});

test("browser refuses client keys, unknown models and a substituted signing key before POST", async (t) => {
  assert.equal(QAVVI_WORKER_PIN, gatewayPin);
  const replacement = await makeManifest(worker, { mode, model });
  const fetch = t.mock.method(globalThis, "fetch", (path, options) => {
    assert.equal(path, "/api/sealed/v1/manifest?model=" + encodeURIComponent(model));
    assert.equal(options.method, "GET");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.body, undefined);
    return Response.json(replacement);
  });
  const send = (extra = {}) => requestSealed({ model, messages: [user("Test")], ...extra }, AbortSignal.timeout(1000));
  await assert.rejects(send({ gatewayKey: "forbidden" }), /keys are not accepted/i);
  await assert.rejects(send({ model: "unknown/model" }), /unsupported/i);
  assert.equal(fetch.mock.callCount(), 0);
  await assert.rejects(send(), /fingerprint/i);
  assert.equal(fetch.mock.callCount(), 1);
});

async function exchange(id) {
  const manifest = await makeManifest(worker, { mode: gatewayMode(id), model: id });
  const review = privatize([user("Please send the $120 receipt to billing@example.invalid. Account: 12345678.")]);
  const expected = [user("Please send the [AMOUNT_1] receipt to [EMAIL_1]. Account: [ACCOUNT_1].")];
  assert.deepEqual(review.messages, expected);
  const { request, session } = await sealRequest(manifest, pin, { messages: review.messages, max_tokens: 64 });
  const consumed = new Set();
  const claim = (key) => {
    if (consumed.has(key)) return false;
    consumed.add(key);
    return true;
  };
  const altered = (request.ciphertext.startsWith("A") ? "B" : "A") + request.ciphertext.slice(1);
  await assert.rejects(openRequest(worker, manifest, { ...request, ciphertext: altered }, claim));
  assert.equal(consumed.size, 0);
  const opened = await openRequest(worker, manifest, request, claim);
  await assert.rejects(openRequest(worker, manifest, request, claim), /already used/);
  assert.deepEqual(opened.payload, { messages: expected, max_tokens: 64 });
  // Synthetic answer only. No inference service is involved.
  const reply = await sealResponse(opened.session, { answer: "Receipt for [AMOUNT_1] to [EMAIL_1]." });
  const { payload, evidence } = await openResponse(session, reply);
  assert.equal(review.restore(payload.answer), "Receipt for $120 to billing@example.invalid.");
  assert.deepEqual(Object.keys(evidence).sort(), ["manifest", "receipt"]);
  assert.doesNotMatch(JSON.stringify(evidence), /billing@example|12345678|\[AMOUNT_1\]|"ciphertext"/);
  assert.equal(evidence.receipt.mode, mode);
  assert.equal(evidence.receipt.model, id);
  assert.equal(await checkReceipt(evidence, pin), true);
  await assert.rejects(checkReceipt(evidence), /fingerprint/i);
  const alteredReceipt = { ...evidence.receipt, mode: "qavvi-gateway" };
  await assert.rejects(checkReceipt({ manifest, receipt: alteredReceipt }, pin));
  return evidence;
}

test("an offline exchange for each model blocks tampering and replay, then verifies the worker receipt", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network access"));
  assert.deepEqual(privateModels.map(({ id }) => id), [model, "openai/gpt-5.4-mini", "google/gemini-3.5-flash"]);
  for (const route of privateModels) await exchange(route.id);
  assert.equal(fetch.mock.callCount(), 0);
});

test("the offline CLI checks a trusted pin and the caller's expected model and mode", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-review-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "sample.receipt.json");
  await writeFile(file, JSON.stringify(await exchange(model)), { mode: 0o600 });
  const run = (expectedMode, expectedModel) => promisify(execFile)(process.execPath, [
    "bin/qavvi-sealed.mjs", "verify", file, "--pin", pin,
    "--mode", expectedMode, "--model", expectedModel,
  ], { timeout: 20000 });
  assert.equal(JSON.parse((await run(mode, model)).stdout).valid, true);
  await assert.rejects(run("qavvi-gateway", model), /Receipt verification failed/);
  await assert.rejects(run(mode, "openai/gpt-5.4-mini"), /Receipt verification failed/);
});
