import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import * as quantum from "qavvi-agent-kit/solana/quantum";

const verify = quantum.verifyQuantumSimulationInput;
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const load = (path) => readFileSync(new URL(path, import.meta.url));
const record = load("../benchmarks/readiness-transfer.json");
const wire = Buffer.from(JSON.parse(record).transaction[0], "base64");
const pins = Object.freeze({
  format: "json",
  expectedSha256:
    "4d7cba9633dffaa285035452737f13502359b6197c573109f03c107d7e2b33a5",
  expectedTransactionId:
    "156bbff38a6f13cb9ca1de20ba3fafb71f2180836cd18a35db67d9a85e0879ea",
});
const binary = Object.freeze({
  ...pins,
  format: "binary",
  expectedSha256:
    "a6a17fa4d9d63bda00e6512ccaa54d26eb223af19f35819ef81d994c09260920",
});

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected RPC"));
  t.after(() => assert.equal(globalThis.fetch.mock.callCount(), 0));
});

test("offline input verification returns independent signed bytes from a pinned file view", () => {
  for (const [bytes, policy] of [
    [record, pins],
    [wire, binary],
  ]) {
    const memory = new Uint8Array(bytes.length + 12).fill(12);
    memory.set(bytes, 5);
    const view = memory.subarray(5, 5 + bytes.length);
    const verified = verify(view, policy);
    assert.deepEqual(verified, new Uint8Array(wire));
    verified[0] ^= 1;
    assert.deepEqual(view, new Uint8Array(bytes));
    const again = verify(view, policy);
    memory.fill(0);
    assert.deepEqual(again, new Uint8Array(wire));
  }
  assert.throws(() => verify(wire, pins));
  assert.throws(() => verify(record, binary));
  const edited = Buffer.concat([record, Buffer.from("\n")]);
  assert.throws(() => verify(edited, pins), /digest/);
  assert.deepEqual(
    verify(edited, { ...pins, expectedSha256: sha(edited) }),
    new Uint8Array(wire),
  );
});

test("both independent pins are required even when the signed message ID survives re-signing", () => {
  const [original, resigned, refreshed] = JSON.parse(
    load("./interop/solana-kit/fixtures/mixed.json"),
  );
  const policy = {
    format: "binary",
    expectedSha256: original.wireSha256,
    expectedTransactionId:
      "fcc5f0e28d42ac273daa8d4110fa3226a5a746702313a16b23e843ffbeee9f03",
  };
  const bytes = (f) => Buffer.from(f.wireBase64, "base64");
  assert.equal(sha(verify(bytes(original), policy)), policy.expectedSha256);
  assert.throws(() => verify(bytes(resigned), policy), /digest/);
  const updatedDigest = (f) => ({ ...policy, expectedSha256: f.wireSha256 });
  assert.equal(
    sha(verify(bytes(resigned), updatedDigest(resigned))),
    resigned.wireSha256,
  );
  assert.throws(
    () => verify(bytes(refreshed), updatedDigest(refreshed)),
    /transaction ID/,
  );
  const badSignature = bytes(original);
  badSignature[4] ^= 1;
  assert.throws(() =>
    verify(badSignature, { ...policy, expectedSha256: sha(badSignature) }),
  );
});

test("matching digests never excuse ambiguous records, wrong labels or invalid transport", () => {
  const text = record.toString();
  for (const input of [
    text.replace("{", '{"transactionId":"private-label",'),
    text.replace("{", '{"signature":"private-label",'),
    text.replace("{", '{"transaction":[],"private-value":0,'),
    JSON.stringify({ result: JSON.parse(text) }),
    JSON.stringify({ transaction: [wire.toString("base64") + " ", "base64"] }),
    Buffer.from([0xff]),
  ]) {
    const bytes = Buffer.from(input);
    assert.throws(
      () => verify(bytes, { ...pins, expectedSha256: sha(bytes) }),
      (e) => !e.message.includes("private-"),
    );
  }
  const vector = Buffer.from(
    JSON.parse(
      load("../examples/quantum-readiness/evidence/rpc/02-transfer.json"),
    ).transaction[0],
    "base64",
  );
  assert.throws(() =>
    verify(vector, { ...binary, expectedSha256: sha(vector) }),
  );
});

test("strict options and bounded evidence reject missing pins and unsafe byte views", () => {
  for (const key of Object.keys(pins)) {
    const omitted = { ...pins };
    delete omitted[key];
    for (const options of [
      omitted,
      { ...pins, [key]: undefined },
      { ...pins, [key]: pins[key].toUpperCase() },
      Object.defineProperty({ ...pins }, key, {
        get() {
          assert.fail("getter");
        },
      }),
    ])
      assert.throws(
        () => verify(record, options),
        (e) => e.code !== "ERR_ASSERTION",
      );
  }
  for (const options of [
    undefined,
    null,
    Object.create(pins),
    { ...pins, samples: 1 },
    { ...pins, expectedTransactionId: [pins.expectedTransactionId] },
  ])
    assert.throws(() => verify(record, options));
  const shared = new Uint8Array(new SharedArrayBuffer(record.length));
  shared.set(record);
  for (const bytes of [
    shared,
    JSON.parse(record),
    new DataView(record.buffer),
    Object.defineProperty(Buffer.from(record), "length", {
      get() {
        assert.fail("getter");
      },
    }),
    new Uint8Array(0),
    new Uint8Array(512 * 1024 + 1),
  ])
    assert.throws(
      () => verify(bytes, pins),
      (e) => e.code !== "ERR_ASSERTION",
    );
  const padded = Buffer.alloc(512 * 1024, 32);
  record.copy(padded);
  assert.deepEqual(
    verify(padded, { ...pins, expectedSha256: sha(padded) }),
    new Uint8Array(wire),
  );
  const large = Buffer.concat([padded, Buffer.from(" ")]);
  assert.throws(() => verify(large, { ...pins, expectedSha256: sha(large) }));
});
