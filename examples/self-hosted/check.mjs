// A cold integration check for a self-hosted worker. Compare its fingerprint
// using an independent channel before setting QAVVI_TRUSTED_PIN.
import assert from "node:assert/strict";
import {
  verifyManifest,
  sealRequest,
  openResponse,
  verifyEvidence,
} from "../../src/sealed.mjs";

const pin = process.env.QAVVI_TRUSTED_PIN;
const model = process.env.QAVVI_MODEL;
const port = Number(process.env.PORT ?? 8787);
assert.match(pin ?? "", /^[a-f0-9]{64}$/);
assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
const base = "http://127.0.0.1:" + port + "/api/sealed/v1";
const metadata = await fetch(base + "/manifest", {
  redirect: "error",
  signal: AbortSignal.timeout(5000),
});
assert.equal(metadata.status, 200);
const manifest = await metadata.json();
await verifyManifest(manifest, pin);
assert.equal(manifest.mode, "self-hosted");
assert.equal(manifest.model, model);
const { session, request } = await sealRequest(manifest, pin, {
  messages: [{ role: "user", content: "Reply with the word green." }],
  max_tokens: 128,
});
function post(envelope) {
  return fetch(base + "/completions", {
    method: "POST",
    redirect: "error",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ manifest, request: envelope }),
    signal: AbortSignal.timeout(95000),
  });
}
const first = request.ciphertext[0] === "A" ? "B" : "A";
const changed = await post({
  ...request,
  ciphertext: first + request.ciphertext.slice(1),
});
assert.equal(changed.status, 400);
console.log("Tampered ciphertext rejected");
const response = await post(request);
assert.equal(response.status, 200);
const { payload, evidence } = await openResponse(
  session,
  await response.json(),
);
await verifyEvidence(evidence, pin);
assert.equal(payload.model, model);
assert.ok(payload.choices[0].message.content.trim());
console.log(
  "Verified response from worker",
  payload.choices[0].message.content,
);
const repeated = await post(request);
assert.equal(repeated.status, 409);
console.log("Replayed request rejected");
