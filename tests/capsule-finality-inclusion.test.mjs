import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createDemoBatchInclusion,
  createDemoInclusion,
} from "../scripts/finality-fec.mjs";
import {
  deriveInclusionBlockId,
  inspectDataShred,
} from "../src/capsules/finality-inclusion.js";
import { verifyTransactionInclusion as verify } from "qavvi-agent-kit/solana/finality";

// Real signed bytes in synthetic FEC sets. No claim about original block data.
const archived = JSON.parse(
  readFileSync(
    new URL("../examples/solana/edgenet-ml-dsa-transfer.json", import.meta.url),
    "utf8",
  ),
);
const legacy = Buffer.from(archived.migration.transaction[0], "base64");
const typed = Buffer.from(archived.record.transaction[0], "base64");
const slot = "1250",
  shredVersion = 46020;
const { proof, blockId } = createDemoInclusion(typed, slot, shredVersion);
const target = { slot, blockId, shredVersion };
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};
const batch = (...entries) =>
  Buffer.concat([
    u64(entries.length),
    ...entries.flatMap((txs) => [
      u64(1),
      Buffer.alloc(32),
      u64(txs.length),
      ...txs,
    ]),
  ]);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
function checkBatch(data, wire) {
  const sample = createDemoBatchInclusion(data, slot, shredVersion);
  return verify(sample.proof, { ...target, blockId: sample.blockId }, wire);
}
function flip(input, offset) {
  const bytes = Buffer.from(input, "base64");
  bytes[offset] ^= 1;
  return bytes.toString("base64");
}
function mutate(fn) {
  const changed = structuredClone(proof);
  fn(changed);
  return changed;
}
function short(n) {
  return n < 128 ? Buffer.of(n) : Buffer.of(128 | (n & 127), n >> 7);
}

// Framing fixtures only. Include real instruction bytes in the v0 payload to
// check that a transaction-shaped substring is never accepted as a transaction.
function v0(data) {
  return Buffer.concat([
    Buffer.of(1),
    Buffer.alloc(64),
    Buffer.of(0x80, 1, 0, 1, 2),
    Buffer.alloc(96),
    Buffer.of(1, 1, 1, 0),
    short(data.length),
    data,
    Buffer.of(1),
    Buffer.alloc(32),
    Buffer.of(1, 3, 2, 4, 5),
  ]);
}
function v1(size = 3) {
  const header = Buffer.of(0x81, 1, 0, 1, 0x0f, 0, 0, 0);
  return Buffer.concat([
    header,
    Buffer.alloc(32),
    Buffer.of(2, 2),
    Buffer.alloc(64),
    Buffer.alloc(16),
    Buffer.of(1, 1, 1, 0, 1, 2, size & 255, size >> 8),
    Buffer.of(0, 19, 0, 0),
    Buffer.alloc(size),
    Buffer.alloc(64),
  ]);
}

test("signed legacy and ML-DSA-44 bytes match independently generated FEC and block roots", () => {
  for (const [wire, expected] of [
    [legacy, "4guvGFR6TE5RxkHFZbHFbmFhiSSQhUotvkaKPTmhhRXN"],
    [typed, "GBo8wXy5eYeAuyu8hCVxPsZGibLEFEtSmNUHYybpRm6J"],
  ]) {
    const sample = createDemoInclusion(wire, slot, shredVersion);
    const pin = { ...target, blockId: expected };
    assert.equal(sample.blockId, expected);
    assert.equal(deriveInclusionBlockId(sample.proof), expected);
    const result = verify(sample.proof, pin, wire);
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(result, {
      ...pin,
      firstShredIndex: 32,
      entryIndex: 0,
      transactionIndex: 0,
      transactionDigest: digest(wire),
      transactionInclusionVerified: true,
      executionVerified: false,
    });
  }
});

test("entry framing identifies the exact transaction amid legacy, v0, v1 and typed signatures", () => {
  const prior = v0(Buffer.alloc(222, 9));
  const next = v1();
  const data = batch([], [legacy, prior], [next, typed], []);
  for (const [wire, entryIndex, transactionIndex] of [
    [legacy, 1, 0],
    [prior, 1, 1],
    [next, 2, 0],
    [typed, 2, 1],
  ]) {
    const result = checkBatch(data, wire);
    assert.equal(result.entryIndex, entryIndex);
    assert.equal(result.transactionIndex, transactionIndex);
    assert.equal(result.transactionDigest, digest(wire));
  }
  const edTyped = Buffer.concat([
    Buffer.of(0x82),
    next.subarray(1, -64),
    Buffer.of(0),
    next.subarray(-64),
  ]);
  assert.equal(
    checkBatch(batch([edTyped, legacy]), legacy).transactionIndex,
    1,
  );
});

test("a batch spanning two full data sets verifies across a FEC boundary and an odd-leaf block tree", () => {
  const data = batch([v1(6400), v1(6500), v1(6900), v1(7000), v1(2190), typed]);
  const sample = createDemoBatchInclusion(data, slot, shredVersion);
  assert.equal(sample.proof.dataShreds.length, 64);
  assert.equal(sample.proof.fecRoots.length, 4);
  const pin = { ...target, blockId: sample.blockId };
  const result = verify(sample.proof, pin, typed);
  assert.equal(result.transactionIndex, 5);
  assert.equal(result.firstShredIndex, 32);
  const index = 32;
  sample.proof.dataShreds[index] = flip(sample.proof.dataShreds[index], 97);
  assert.throws(() => verify(sample.proof, pin, typed));
});

test("an inner payload, duplicate bytes, signature prefix and partially matching message are insufficient", () => {
  const inner = v0(legacy);
  assert.throws(() => checkBatch(batch([inner]), legacy), /absent/);
  assert.throws(
    () => checkBatch(batch([legacy], [legacy]), legacy),
    /Ambiguous/,
  );
  for (const shorter of [
    typed.subarray(0, 164),
    typed.subarray(-2420),
    typed.subarray(0, -1),
  ])
    assert.throws(() => verify(proof, target, shorter), /absent/);
  const changed = Buffer.from(typed);
  changed[160] ^= 1;
  assert.throws(() => verify(proof, target, changed), /absent/);
});

test("wrong block, slot, network, parent, FEC order or count rejects the same shreds", () => {
  for (const pin of [
    { ...target, slot: "1251" },
    { ...target, slot: "01250" },
    { ...target, blockId: proof.fecRoots[0] },
    { ...target, shredVersion: shredVersion + 1 },
    { ...target, shredVersion: String(shredVersion) },
  ])
    assert.throws(() => verify(proof, pin, typed));
  for (const fn of [
    (p) => (p.parentSlot = "1248"),
    (p) => (p.parentBlockId = p.fecRoots[1]),
    (p) => p.fecRoots.reverse(),
    (p) => p.fecRoots.pop(),
    (p) => p.fecRoots.push(p.fecRoots[2]),
    (p) => (p.fecRoots[2] = p.fecRoots[1]),
    (p) => (p.fecRoots[1] = p.fecRoots[0]),
  ])
    assert.throws(() => verify(mutate(fn), target, typed));
});

test("the preceding delimiter and every ordered data shred are authenticated including padding and proofs", () => {
  for (const fn of [
    (p) => (p.previousShred = null),
    (p) => (p.previousShred = p.dataShreds[19]),
    (p) => (p.previousShred = flip(p.previousShred, 85)),
    (p) => (p.previousShred = flip(p.previousShred, 1103)),
    (p) => (p.dataShreds[4] = p.dataShreds[5]),
    (p) => p.dataShreds.reverse(),
    (p) => p.dataShreds.shift(),
    (p) => p.dataShreds.pop(),
    (p) => (p.dataShreds[0] += "="),
    (p) => (p.dataShreds[1] = flip(p.dataShreds[1], 98)),
    (p) => (p.dataShreds[11] = flip(p.dataShreds[11], 229)),
    (p) => (p.dataShreds[14] = flip(p.dataShreds[14], 1051)),
    (p) => (p.dataShreds[16] = flip(p.dataShreds[16], 1202)),
    (p) => (p.dataShreds[31] = flip(p.dataShreds[31], 85)),
  ])
    assert.throws(() => verify(mutate(fn), target, typed));
});

test("only committed data is asserted, separate leader signatures do not affect byte inclusion", () => {
  const copy = mutate((p) => (p.dataShreds[1] = flip(p.dataShreds[1], 1)));
  assert.deepEqual(verify(copy, target, typed), verify(proof, target, typed));
  const raw = Buffer.from(proof.dataShreds.at(-1), "base64");
  assert.deepEqual(inspectDataShred(raw), {
    slot,
    index: 63,
    shredVersion,
    fecSetIndex: 32,
    fecRoot: proof.fecRoots[1],
    batchComplete: true,
    lastInSlot: false,
  });
  for (const mutateBytes of [
    (b) => (b[64] = 0x66),
    (b) => (b[64] = 0x95),
    (b) => (b[64] = 0xb7),
    (b) => (b[85] = 0x80),
    (b) => b.writeUInt16LE(0, 83),
    (b) => b.writeUInt16LE(1052, 86),
    (b) => b.writeUInt16LE(87, 86),
    (b) => b.writeUInt32LE(32768, 73),
    (b) => b.writeUInt32LE(62, 73),
    (b) => b.writeUInt32LE(33, 79),
  ]) {
    const b = Buffer.from(raw);
    mutateBytes(b);
    assert.throws(() => inspectDataShred(b));
  }
  assert.throws(() => inspectDataShred(raw.subarray(1)));
});

test("a Merkle-committed block marker, malformed packet or incomplete entry cannot stand in for a transaction", () => {
  const badScheme = Buffer.from(typed);
  badScheme[164] = 2;
  const badMask = v1();
  badMask[4] = 1;
  const wrongVersion = v1();
  wrongVersion[0] = 0x83;
  const nonMinimal = Buffer.concat([
    legacy.subarray(0, 197),
    Buffer.of(0x81, 0),
    legacy.subarray(198),
  ]);
  for (const data of [
    Buffer.concat([u64(0), typed]),
    Buffer.concat([u64(2n ** 64n - 1n), typed]),
    batch([typed]).subarray(0, -1),
    Buffer.concat([batch([typed]), Buffer.of(1)]),
    batch([badScheme, typed]),
    batch([typed, badMask]),
    batch([typed, wrongVersion]),
    batch([nonMinimal, typed]),
    batch([v0(Buffer.alloc(1240)), typed]),
    batch([v1(8192), typed]),
  ])
    assert.throws(() => checkBatch(data, typed));
});

test("oversized and sparse inputs fail before unbounded decoding or invoking an array accessor", () => {
  let called = false;
  const sparse = mutate((p) =>
    Object.defineProperty(p.dataShreds, 0, {
      get() {
        called = true;
        return proof.dataShreds[0];
      },
    }),
  );
  assert.throws(() => verify(sparse, target, typed));
  assert.equal(called, false);
  assert.throws(() =>
    verify({ ...proof, fecRoots: Array(1025) }, target, typed),
  );
  assert.throws(() =>
    verify({ ...proof, dataShreds: Array(32800) }, target, typed),
  );
  assert.throws(() => verify(proof, target, new Uint8Array(8193)));
  const shared = new Uint8Array(new SharedArrayBuffer(typed.length));
  shared.set(typed);
  assert.throws(() => verify(proof, target, shared));
  assert.throws(() => verify({ ...proof, slot }, target, typed));
});
