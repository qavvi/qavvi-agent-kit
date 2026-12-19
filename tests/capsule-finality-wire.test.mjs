import { strict as assert } from "node:assert";
import { test } from "node:test";
import bs58 from "bs58";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  assembleFinalityVotes,
  createFinalityCollector,
  decodeFinalityChunk,
  verifyFinalityVote,
} from "../src/capsules/finality-wire.js";

const shred = 0x8123;
const context = Buffer.from("ALPENGLOW_PQF", "ascii");
// Independent wire writer with a slot above the safe JS integer range.
const slot = 0xfedcba9876543210n;
const block = Buffer.alloc(32, 0xab);
const account = Buffer.alloc(32, 0xcd);
const message = Buffer.concat([Buffer.from("1032547698badcfe", "hex"), block]);
const keys = ml_dsa44.keygen(new Uint8Array(32).fill(91));
const signature = ml_dsa44.sign(message, keys.secretKey, {
  context,
  extraEntropy: false,
});

function datagrams(sig = signature, voter = account, target = message) {
  const slices = [sig.slice(0, 1080), sig.slice(1080, 2160), sig.slice(2160)];
  return slices.map((slice, i) =>
    Buffer.concat([Buffer.from([2, i, 0x23, 0x81]), target, voter, slice]),
  );
}

const frames = datagrams();
const change = (bytes, offset) => {
  const b = Buffer.from(bytes);
  b[offset] ^= 1;
  return b;
};

test("v2 datagrams decode exact LE fields and reassemble out of order", () => {
  assert.deepEqual(
    frames.map((f) => f.length),
    [1156, 1156, 336],
  );
  const decoded = decodeFinalityChunk(frames[2], shred);
  assert.deepEqual(decoded, {
    version: 2,
    chunkIndex: 2,
    shredVersion: shred,
    slot: String(slot),
    blockId: bs58.encode(block),
    voteAccount: bs58.encode(account),
    signatureChunk: signature.slice(2160),
  });
  const [vote] = assembleFinalityVotes(
    [frames[2], frames[0], frames[1]],
    shred,
  );
  assert.deepEqual(vote.signature, signature);
  assert.equal(verifyFinalityVote(vote, keys.publicKey), true);
});

test("undersized, padded, unsupported or foreign datagrams never enter the collector", () => {
  const c = createFinalityCollector(shred);
  c.push(frames[0]);
  const invalid = [
    null,
    "",
    [...frames[0]],
    change(frames[0], 0),
    change(frames[2], 1),
    change(frames[0], 2),
    change(frames[0], 3),
    datagrams(signature, Buffer.alloc(32))[0],
    Buffer.concat([frames[2], Buffer.alloc(820)]),
    frames[1].subarray(0, 336),
    ...frames.flatMap((f) => [f.subarray(1), Buffer.concat([f, Buffer.of(0)])]),
  ];
  for (const packet of invalid) {
    assert.throws(() => decodeFinalityChunk(packet, shred));
    assert.deepEqual(c.push(packet), { status: "dropped", reason: "invalid" });
    assert.equal(c.pending, 1);
  }
  for (const n of [-1, 65536, NaN, 1.5, String(shred), undefined]) {
    assert.throws(() => createFinalityCollector(n));
    assert.throws(() => decodeFinalityChunk(frames[0], n));
  }
  for (const n of [0, -1, 4097, Infinity, 1.5])
    assert.throws(() => createFinalityCollector(shred, n));
});

test("collector separates slot, block and vote account and owns incoming bytes", () => {
  const c = createFinalityCollector(shred);
  const buffer = Buffer.from(frames[0]);
  c.push(buffer);
  buffer.fill(0);
  for (const offset of [4, 12, 44]) c.push(change(frames[1], offset));
  assert.equal(c.pending, 4);
  c.push(frames[2]);
  const result = c.push(frames[1]);
  assert.equal(result.status, "complete");
  assert.deepEqual(result.vote.signature, signature);
  assert.equal(c.pending, 3);
  c.clear();
  assert.equal(c.pending, 0);
});

test("bounded FIFO resists duplicate refresh and discards conflicting partial votes", () => {
  const c = createFinalityCollector(shred, 2);
  const [a, b, d] = [1, 2, 3].map((n) =>
    datagrams(signature, Buffer.alloc(32, n)),
  );
  c.push(a[1]);
  c.push(b[2]);
  assert.deepEqual(c.push(a[1]), { status: "dropped", reason: "duplicate" });
  assert.deepEqual(c.push(d[0]), { status: "pending", evicted: true });
  assert.equal(c.pending, 2);
  c.push(b[0]);
  assert.equal(c.push(b[1]).status, "complete");
  assert.deepEqual(c.push(change(d[0], 77)), {
    status: "dropped",
    reason: "conflict",
  });
  assert.equal(c.pending, 0);
});

test("a batch needs complete, distinct votes for exactly one target", () => {
  const [a, b, c] = frames;
  const [d, e, f] = datagrams(signature, Buffer.alloc(32, 99));
  assert.equal(assembleFinalityVotes([d, c, f, b, a, e], shred).length, 2);
  for (const batch of [
    [],
    new Array(12291),
    new Array(3),
    Object.defineProperty([a, b, c], 0, {
      get() {
        return a;
      },
    }),
    [a, b],
    [a, b, b],
    [a, b, d],
    [a, b, change(a, 80)],
    [...frames, ...frames],
    [a, b, change(c, 2)],
    [a, b, c, ...[d, e, f].map((p) => change(p, 4))],
    [a, b, c, ...[d, e, f].map((p) => change(p, 12))],
  ])
    assert.throws(() => assembleFinalityVotes(batch, shred));
});

test("signature covers the full slot, block ID and FIPS 204 context", () => {
  const [vote] = assembleFinalityVotes(frames, shred);
  const verify = (patch) =>
    verifyFinalityVote({ ...vote, ...patch }, keys.publicKey);
  for (const slot of [
    "",
    "00",
    "01",
    "+1",
    "-1",
    "1.0",
    " 1",
    1,
    "18446744073709551616",
    String(1n + BigInt(vote.slot)),
  ]) {
    assert.throws(() => verify({ slot }));
  }
  for (const blockId of [
    null,
    "",
    bs58.encode(Buffer.alloc(31)),
    bs58.encode(change(block, 31)),
  ])
    assert.throws(() => verify({ blockId }));
  for (const signature of [
    change(vote.signature, 0),
    vote.signature.slice(1),
    ml_dsa44.sign(message, keys.secretKey, { extraEntropy: false }),
    ml_dsa44.sign(message, keys.secretKey, {
      context: Buffer.from("ALPENGLOW_PQX"),
      extraEntropy: false,
    }),
  ])
    assert.throws(() => verify({ signature }));
  assert.throws(() => verify({ voteAccount: "" }));
  assert.throws(() => verifyFinalityVote(vote, change(keys.publicKey, 0)));
  assert.throws(() => verifyFinalityVote(vote, keys.publicKey.slice(1)));
});
