import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import bs58 from "bs58";
import { finalityEpochDigest } from "qavvi-agent-kit/solana/finality";
import {
  replayPeerVoteBundle,
  votePeerRevision,
} from "qavvi-agent-kit/solana/vote-peer";

function read(name) {
  const path = "../examples/solana/finality-demo/" + name + ".json";
  return JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
}

const demo = read("bundle");
const pins = read("trust");
const target = read("target");
const epochs = demo.epochs.slice(1);
const trust = {
  ...pins,
  revision: votePeerRevision,
  activationEpoch: "11",
  activationSlot: "1110",
  epochDigests: pins.epochDigests.slice(1),
  rankDigests: [
    "0e99bbf9f01c971781bc8d83c274631c87e7f97a2105c16862a4303e85a6b145",
    "e53627463d20c313e1e1e0120a0f6e499bf54bc518a2b5f3ad70649d4b77e972",
  ],
};

// Reuse public signatures over slot and block ID. The second voter rotates
// its key in epoch 12, when the first two peers also swap assignments.
const proofs = demo.proofs.slice(1).map(({ epoch, slot, blockId, chunks }) => {
  const peers = epoch === "11" ? [1, 2, 3] : [2, 1, 3];
  const { validators } = epochs.find((record) => record.epoch === epoch);
  const rankMap = validators.map(({ voteAccount }, i) => ({
    voteAccount,
    identity: bs58.encode(Buffer.alloc(32, peers[i])),
  }));
  const packets = chunks.map((chunk) => {
    const old = Buffer.from(chunk, "base64");
    const account = bs58.encode(old.subarray(44, 76));
    const { identity } = rankMap.find((row) => row.voteAccount === account);
    const bytes = Buffer.concat([old.subarray(0, 44), old.subarray(76)]);
    return { identity, bytes: bytes.toString("base64") };
  });
  return { epoch, slot, blockId, rankMap, packets };
});
const bundle = { revision: votePeerRevision, epochs, proofs };

test("peer replay waits for the earlier epoch across key rotation and peer reassignment", () => {
  const { result, trace } = replayPeerVoteBundle(bundle, trust, target);
  assert.equal(result.revision, votePeerRevision);
  assert.equal(result.activationEpoch, trust.activationEpoch);
  assert.equal(result.activationSlot, trust.activationSlot);
  assert.equal(result.shredVersion, trust.shredVersion);
  assert.equal(result.slot, target.slot);
  assert.equal(result.blockId, target.blockId);
  assert.equal(result.scope, "block-only");
  assert.equal(result.certificate.epoch, "12");
  assert.equal(result.certificate.directProofVerified, true);
  assert.equal(result.epochContinuityVerified, true);
  assert.equal(result.networkActivationVerified, false);
  assert.equal(result.transportAuthenticated, false);
  assert.equal(result.transactionInclusionVerified, false);
  assert.deepEqual(
    trace.map((row) => [
      row.epoch,
      row.current.signed,
      row.next.signed,
      row.missingEpoch,
      row.lastVerifiedSlot,
    ]),
    [
      ["12", "61", "68", "11", null],
      ["11", "65", "62", null, "1250"],
    ],
  );
  for (const [index, row] of trace.entries()) {
    const pin = 1 - index; // Proofs arrived in reverse epoch order.
    assert.equal(row.blockId, proofs[index].blockId);
    assert.equal(row.epochDigest, trust.epochDigests[pin]);
    assert.equal(row.nextDigest, trust.epochDigests[pin + 1]);
    assert.equal(row.rankDigest, trust.rankDigests[pin]);
  }
  const ordered = structuredClone(bundle);
  ordered.proofs.reverse();
  for (const proof of ordered.proofs) {
    proof.rankMap.reverse();
    proof.packets.reverse();
  }
  assert.deepEqual(replayPeerVoteBundle(ordered, trust, target).result, result);
});

test("peer replay requires independent revision, activation, stake and rank pins", () => {
  for (const patch of [
    { revision: demo.revision },
    { genesisHash: target.blockId },
    { shredVersion: trust.shredVersion + 1 },
    { activationSlot: "1151" }, // First proof predates activation.
    { epochDigests: trust.epochDigests.slice(0, -1) },
    { epochDigests: trust.epochDigests.with(2, trust.epochDigests[0]) },
    { rankDigests: trust.rankDigests.toReversed() },
    { rankDigests: trust.rankDigests.slice(1) },
    { rankDigests: [...trust.rankDigests, trust.rankDigests[0]] },
  ])
    assert.throws(() =>
      replayPeerVoteBundle(bundle, { ...trust, ...patch }, target),
    );
  for (const patch of [{ revision: demo.revision }, { trust }, { target }])
    assert.throws(() =>
      replayPeerVoteBundle({ ...bundle, ...patch }, trust, target),
    );
});

test("peer replay requires exactly one quorum per epoch through the requested target", () => {
  for (const expected of [
    { slot: "1251", blockId: target.blockId },
    { slot: target.slot, blockId: proofs[1].blockId },
    { slot: proofs[1].slot, blockId: proofs[1].blockId },
  ])
    assert.throws(() => replayPeerVoteBundle(bundle, trust, expected));
  for (const incomplete of [
    { epochs: epochs.toReversed() },
    { proofs: [proofs[0]] }, // Target alone cannot establish continuity.
    { proofs: [proofs[0], proofs[0]] },
  ])
    assert.throws(() =>
      replayPeerVoteBundle({ ...bundle, ...incomplete }, trust, target),
    );
  for (const i of [0, 1]) {
    const changed = structuredClone(bundle);
    changed.proofs[i].packets.splice(0, 3);
    assert.throws(
      () => replayPeerVoteBundle(changed, trust, target),
      /Insufficient stake/,
    );
  }
});

test("peer replay rejects oversized or sparse archives before reading packet data", () => {
  const oversized = {
    ...bundle,
    epochs: Array(66),
    proofs: Array(65),
  };
  const extraPins = {
    ...trust,
    epochDigests: Array(66),
    rankDigests: Array(65),
  };
  assert.throws(
    () => replayPeerVoteBundle(oversized, extraPins, target),
    /one proof and rank pin/,
  );
  const sparse = structuredClone(bundle);
  delete sparse.proofs[1];
  assert.throws(() => replayPeerVoteBundle(sparse, trust, target));
  let called = false;
  const changed = structuredClone(bundle);
  Object.defineProperty(changed.proofs[0].packets, 0, {
    get() {
      called = true;
      return proofs[0].packets[0];
    },
  });
  assert.throws(() => replayPeerVoteBundle(changed, trust, target));
  assert.equal(called, false);
});

test("a valid current quorum cannot compensate for 59 percent of lookahead stake", () => {
  const changed = structuredClone(bundle);
  const last = changed.epochs.at(-1);
  last.validators[0].stake = "32";
  last.validators[2].stake = "41";
  const digest = finalityEpochDigest({
    ...last,
    validators: last.validators.map((v) => ({
      ...v,
      publicKey: Buffer.from(v.publicKey, "base64"),
    })),
  });
  const short = { ...trust, epochDigests: trust.epochDigests.with(-1, digest) };
  assert.throws(
    () => replayPeerVoteBundle(changed, short, target),
    /Insufficient stake/,
  );
});

test("peer replay rejects stale assignments, malformed packets and noncanonical base64", () => {
  for (const edit of [
    (p) => {
      // The rank pin covers nonvoters too.
      p.rankMap[2].identity = target.blockId;
    },
    (p) => {
      p.packets[0].identity = proofs[1].rankMap[0].identity;
    },
    (p) => {
      p.packets[0].bytes = demo.proofs[1].chunks[0];
    },
    (p) => {
      p.packets[0].bytes = p.packets[0].bytes.slice(0, -1);
    },
    (p) => {
      p.packets[0].voteAccount = p.rankMap[0].voteAccount;
    },
    (p) => {
      p.packets[0] = p.packets[1];
    },
  ]) {
    const changed = structuredClone(bundle);
    edit(changed.proofs[0]);
    assert.throws(
      () => replayPeerVoteBundle(changed, trust, target),
      edit.toString(),
    );
  }
});
