import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  copyEvidence,
  decodeEnvelope,
  encodeEnvelope,
} from "../src/capsules/public-envelope.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const evidence = {
  record: Uint8Array.of(255),
  audit: Uint8Array.of(0, 1),
  collateral: Uint8Array.of(10, 254, 251),
};
const envelope = {
  version: "qavvi-public-payment-bundle-v1",
  record: "/w==",
  audit: "AAE=",
  collateral: "Cv77",
};
const compact = JSON.stringify(envelope);

function reject(input) {
  const bytes = Buffer.from(input);
  assert.throws(() => decodeEnvelope(bytes, digest(bytes)), {
    message: "Invalid public payment bundle.",
  });
}

test("a compact envelope preserves each exact view and returns owned bytes", () => {
  const view = Buffer.of(4, 0, 1, 5).subarray(1, -1);
  const snapshot = copyEvidence(view, 2);
  const encoded = encodeEnvelope({ ...evidence, audit: view });
  view.fill(7);
  assert.deepEqual(snapshot, evidence.audit);
  assert.ok(Object.isFrozen(encoded));
  assert.deepEqual(encoded, envelope);
  assert.equal(JSON.stringify(encoded), compact);
  for (const text of [compact, compact + "\n"]) {
    const input = Buffer.from("!" + text + "!").subarray(1, -1);
    const result = decodeEnvelope(input, digest(text));
    input.fill(0);
    assert.deepEqual(result, evidence);
  }
});

test("a matching external SHA-256 is required before any base64 decoding", (t) => {
  const decode = t.mock.method(globalThis, "atob");
  const bytes = Buffer.from(compact);
  for (const pin of [
    undefined, null, "", digest(compact).toUpperCase(), digest(compact + "\n"),
    { toString: () => digest(compact) },
  ]) assert.throws(() => decodeEnvelope(bytes, pin));
  assert.equal(decode.mock.callCount(), 0);
});

test("even pinned input must use the exact field order and literal compact JSON", () => {
  for (const text of [
    compact.replace("-v1", "-v2"),
    compact.replace('"record":', '"record":null,$&'),
    compact.replace('"record":', '"r\\u0065cord":null,$&'),
    compact.replace('"audit"', '"aud\\u0069t"'),
    compact.replace(',"audit":"AAE="', ""),
    compact.replace('"record":"/w==","audit":"AAE="', '"audit":"AAE=","record":"/w=="'),
    compact.replace("}", ',"__proto__":{}}'),
    compact.replace("}", ',"expectedSha256":"private content"}'),
    JSON.stringify(envelope, null, 2),
    compact + "\r\n",
    compact + "\n\n",
    compact + compact,
    "\ufeff" + compact,
    Buffer.concat([Buffer.from(compact), Buffer.of(255)]),
    "[".repeat(50_000) + "]".repeat(50_000),
  ]) reject(text);
});

test("all three fields require nonempty canonical padded base64", () => {
  for (const field of Object.keys(evidence)) {
    for (const spelling of ["", "/w", "/x==", "AAF=", "_w==", " /w==   ", null, [1]])
      reject(JSON.stringify({ ...envelope, [field]: spelling }));
  }
  for (const escaped of ["\\u002fw==", "\\/w==", "/\\u0077==", "/w=\\u003d"]) {
    const alias = compact.replace("/w==", escaped);
    assert.deepEqual(JSON.parse(alias), envelope);
    reject(alias);
  }
});

test("the encoder rejects inherited, extra, hidden and accessor fields without reading them", () => {
  let reads = 0;
  const get = () => { reads++; return evidence.audit; };
  for (const options of [
    Object.create(evidence),
    Object.assign(Object.create(null), evidence),
    Object.assign(Object.create({ version: envelope.version }), evidence),
    { ...evidence, [Symbol()]: true },
    { ...evidence, signature: "unknown" },
    Object.defineProperty({ ...evidence }, "audit", { enumerable: false }),
    Object.defineProperty({ ...evidence }, "audit", { get }),
  ]) assert.throws(() => encodeEnvelope(options));
  assert.equal(reads, 0);
});

test("only bounded, nonempty byte views are copied without calling getters", () => {
  let reads = 0;
  const get = () => { reads++; return 1; };
  for (const value of [
    null, "raw", [1], new Uint8Array(), new Uint16Array(1), new DataView(new ArrayBuffer(1)),
    Object.create(Uint8Array.prototype), new Proxy(evidence.record, {}),
    Object.setPrototypeOf(new Uint8Array(1), Object.create(Uint8Array.prototype)),
    new Uint8Array(new SharedArrayBuffer(1)),
    Object.defineProperty(new Uint8Array(1), "length", { get }),
    Object.defineProperty(new Uint8Array(1), "buffer", { get }),
    Object.defineProperty(new Uint8Array(8 * 1024 * 1024 + 1), "byteLength", { get }),
  ]) {
    assert.throws(() => encodeEnvelope({ ...evidence, record: value }));
    assert.throws(() => decodeEnvelope(value, digest(compact)));
  }
  assert.equal(reads, 0);
  for (const max of [undefined, 0, -1, NaN, Infinity, "1"])
    assert.throws(() => copyEvidence(evidence.record, max));
});

test("an oversized bundle is rejected before the decoder reads the JSON", (t) => {
  const bytes = new Uint8Array(8 * 1024 * 1024 + 1);
  const decoder = t.mock.method(TextDecoder.prototype, "decode");
  assert.throws(() => decodeEnvelope(bytes, digest(bytes)));
  assert.equal(decoder.mock.callCount(), 0);
});

test("each byte limit is inclusive and also applies after base64 decoding", () => {
  const limits = { record: 5 * 1024 * 1024, audit: 64 * 1024, collateral: 512 * 1024 };
  const full = {};
  for (const [name, max] of Object.entries(limits)) {
    const bytes = Buffer.alloc(max + 1, 255);
    full[name] = new Uint8Array(bytes.subarray(0, max));
    assert.throws(() => encodeEnvelope({ ...evidence, [name]: bytes }));
    const encoded = bytes.toString("base64");
    assert.equal(encoded.length, Math.ceil(max / 3) * 4);
    reject(JSON.stringify({ ...envelope, [name]: encoded }));
    reject(JSON.stringify({ ...envelope, [name]: encoded + "AAAA" }));
  }
  const bytes = Buffer.from(JSON.stringify(encodeEnvelope(full)));
  assert.deepEqual(decodeEnvelope(bytes, digest(bytes)), full);
});
