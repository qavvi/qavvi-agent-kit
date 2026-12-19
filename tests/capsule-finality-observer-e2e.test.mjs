import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createFinalityObserver,
  verifyFinalityBundle,
} from "qavvi-agent-kit/solana/finality";

function read(name) {
  const url = new URL(
    "../examples/solana/finality-demo/" + name + ".json",
    import.meta.url,
  );
  return JSON.parse(readFileSync(url, "utf8"));
}
const trust = read("trust");
const target = read("target");
const { epochs, proofs } = read("bundle");
const [first, later, gap] = proofs; // Epochs 10, 12, 11 in arrival order.
const earliest = { slot: first.slot, blockId: first.blockId };
const unpack = (chunk) => Buffer.from(chunk, "base64");
const roundTrip = (value) => JSON.parse(JSON.stringify(value));
const start = (checkpoint) => createFinalityObserver(trust, epochs, checkpoint);
const feed = (observer, proof, ...indices) =>
  indices.map((i) => observer.push(unpack(proof.chunks[i])));

test("interleaved votes survive restart at subquorum, partial datagrams do not", () => {
  const live = start();
  // The same voter appears on both blocks. Reassemble by the full target.
  for (const i of [2, 0, 1]) {
    const expected = i === 1 ? "counted" : "pending";
    for (const proof of [first, later])
      assert.equal(live.push(unpack(proof.chunks[i])), expected);
  }
  assert.deepEqual(feed(live, first, 4, 3), ["pending", "pending"]);
  const saved = roundTrip(live.checkpoint());
  assert.equal(saved.proofs.length, 2);
  for (const proof of saved.proofs) assert.equal(proof.chunks.length, 3);
  const restored = start(saved);
  assert.equal(restored.status().voteCount, 2);
  assert.equal(restored.status().blockCount, 2);
  assert.equal(restored.status().lastVerified, null);
  assert.throws(() => restored.verifyBlock(earliest));
  assert.throws(() => restored.exportBundle(earliest));
  assert.deepEqual(feed(restored, first, 5, 4, 3), [
    "pending",
    "pending",
    "quorum",
  ]);
  assert.equal(restored.status().voteCount, 3);
  assert.equal(restored.verifyBlock(earliest).slot, earliest.slot);
  assert.throws(() => restored.verifyBlock(target));
});

test("a restart preserves the epoch gap until late votes unlock portable evidence", () => {
  const live = start();
  for (const proof of [later, first]) {
    assert.equal(feed(live, proof, 3, 0, 4, 1, 5, 2).at(-1), "quorum");
  }
  assert.equal(feed(live, gap, 1, 0, 2).at(-1), "counted");
  const restored = start(roundTrip(live.checkpoint()));
  for (const observer of [live, restored]) {
    const status = observer.status();
    assert.equal(status.voteCount, 5);
    assert.equal(status.blockCount, 3);
    assert.equal(status.missingEpoch, gap.epoch);
    assert.equal(status.lastVerified.slot, first.slot);
    assert.throws(() => observer.verifyBlock(target));
    assert.throws(() => observer.exportBundle(target));
    const bundle = roundTrip(observer.exportBundle(earliest));
    assert.deepEqual(
      verifyFinalityBundle(bundle, trust, earliest),
      observer.verifyBlock(earliest),
    );
  }
  assert.equal(feed(restored, gap, 4, 5, 3).at(-1), "quorum");
  assert.equal(restored.status().missingEpoch, null);
  assert.equal(restored.status().lastVerified.slot, target.slot);
  feed(restored, gap, 3, 4, 5);
  assert.equal(restored.status().voteCount, 6);
  const bundle = roundTrip(restored.exportBundle(target));
  const replayed = verifyFinalityBundle(bundle, trust, target);
  assert.deepEqual(replayed, restored.verifyBlock(target));
  assert.equal(replayed.transactionInclusionVerified, false);
  assert.equal(replayed.certificate.current.signed, "61");
  assert.equal(replayed.certificate.next.signed, "68");
});

test("restart can extend the authenticated epoch prefix without changing the network or activation", () => {
  const initial = createFinalityObserver(
    { ...trust, epochDigests: trust.epochDigests.slice(0, 2) },
    epochs.slice(0, 2),
  );
  feed(initial, first, 0, 1, 2, 3, 4, 5);
  assert.equal(initial.push(unpack(gap.chunks[0])), "dropped");
  const saved = roundTrip(initial.checkpoint());
  const extended = start(saved);
  for (const block of [gap, later])
    assert.equal(feed(extended, block, 0, 1, 2, 3, 4, 5).at(-1), "quorum");
  assert.deepEqual(
    extended.verifyBlock(earliest),
    initial.verifyBlock(earliest),
  );
  assert.equal(extended.verifyBlock(target).slot, target.slot);
  for (const changed of [
    { ...trust, activationSlot: "1011" },
    { ...trust, shredVersion: trust.shredVersion + 1 },
  ])
    assert.throws(() => createFinalityObserver(changed, epochs, saved));
  assert.throws(() => start({ ...saved, pinDigest: "0".repeat(64) }));
  assert.throws(() => start({ ...saved, revision: "f".repeat(40) }));
});

test("checkpoint recovery authenticates votes again and rejects embedded trust or status", () => {
  const live = start();
  feed(live, first, 0, 1, 2);
  const saved = roundTrip(live.checkpoint());
  for (const field of [
    "trust",
    "epochs",
    "epochDigests",
    "status",
    "lastVerified",
    "voteCount",
  ])
    assert.equal(Object.hasOwn(saved, field), false);
  for (const edit of [
    (c) => {
      c.trust = trust;
    },
    (c) => {
      c.status = live.status();
    },
    (c) => {
      c.lastVerified = target;
    },
    (c) => {
      c.proofs[0].epoch = gap.epoch;
    },
    (c) => {
      c.proofs[0].blockId = target.blockId;
    },
    (c) => c.proofs[0].chunks.pop(),
    (c) => c.proofs.push(c.proofs[0]),
    (c) => {
      const chunks = c.proofs[0].chunks;
      const packet = unpack(chunks[0]);
      packet[100] ^= 1;
      chunks[0] = packet.toString("base64");
    },
  ]) {
    const malformed = structuredClone(saved);
    edit(malformed);
    assert.throws(() => start(malformed));
  }
  const records = structuredClone(epochs);
  records[0].validators[0].stake = "100";
  assert.throws(() => createFinalityObserver(trust, records, saved));
});

test("unauthenticated datagrams for other slots never allocate tracked blocks", () => {
  const observer = start();
  assert.equal(observer.push(new Uint8Array(0)), "dropped");
  for (let slot = 1010n; slot < 1042n; slot++) {
    for (const i of [0, 1, 2]) {
      const packet = unpack(first.chunks[i]);
      packet.writeBigUInt64LE(slot, 4);
      const state = observer.push(packet);
      if (i === 2) assert.equal(state, "dropped");
      assert.equal(observer.status().blockCount, 0);
    }
  }
  assert.equal(observer.status().voteCount, 0);
  assert.deepEqual(observer.checkpoint().proofs, []);
  assert.equal(feed(observer, first, 0, 1, 2).at(-1), "counted");
  assert.equal(observer.status().blockCount, 1);
  assert.equal(observer.status().voteCount, 1);
});
