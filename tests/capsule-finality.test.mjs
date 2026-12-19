import assert from "node:assert/strict";
import { test } from "node:test";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  SIMD_0772,
  createFinalityVerifier,
  finalityEpochDigest,
} from "../src/capsules/finality.js";

// Synthetic, offline test network. Pins here stand in for a caller's trusted
// replay. Epoch 7 starts at slot 70 but voting only activates at slot 73.
const id = (n) => bs58.encode(Buffer.alloc(32, n));
const genesisHash = id(99);
const keys = Array.from({ length: 6 }, () => ml_dsa44.keygen());
const block = (slot, n = slot) => ({ slot: String(slot), blockId: id(n) });
function epoch(
  number,
  members = [
    [1, 60],
    [2, 40],
  ],
) {
  return {
    genesisHash,
    epoch: String(number),
    firstSlot: String(number * 10),
    lastSlot: String(number * 10 + 9),
    validators: members.map(([account, stake, key = account]) => ({
      voteAccount: id(account),
      stake: String(stake),
      publicKey: keys[key].publicKey.slice(),
    })),
  };
}
function trust(records) {
  return {
    genesisHash,
    shredVersion: 11,
    activationEpoch: "7",
    activationSlot: "73",
    epochDigests: records.map(finalityEpochDigest),
  };
}
function load(...records) {
  const verifier = createFinalityVerifier(trust(records));
  records.forEach(verifier.addEpoch);
  return verifier;
}
function vote(target, account = 1, key = account) {
  const message = Buffer.alloc(40);
  message.writeBigUInt64LE(BigInt(target.slot));
  message.set(bs58.decode(target.blockId), 8);
  return {
    ...target,
    voteAccount: id(account),
    signature: ml_dsa44.sign(message, keys[key].secretKey, {
      context: Buffer.from("ALPENGLOW_PQF"),
    }),
  };
}
function proof(target, ...votes) {
  return {
    ...target,
    epoch: String(BigInt(target.slot) / 10n),
    votes: votes.length ? votes : [vote(target)],
  };
}

test("counts only common voters, with each epoch's full denominator and weights", () => {
  const current = epoch(7, [
    [1, 25],
    [2, 35],
    [3, 40],
  ]);
  const next = epoch(8, [
    [1, 33, 5],
    [2, 27],
    [4, 40],
  ]);
  const v = load(current, next);
  const target = block(73);
  const departing = vote(target, 3);
  const insufficient = v.submitVotes(proof(target, departing, vote(target)));
  assert.equal(insufficient.directProofVerified, false);
  assert.equal(insufficient.countedAccounts, 1);
  assert.deepEqual(insufficient.current, {
    signed: "25",
    total: "100",
    met: false,
  });
  assert.deepEqual(insufficient.next, {
    signed: "33",
    total: "100",
    met: false,
  });
  assert.throws(() => v.verifyBlock(target));
  // The next epoch's replacement key cannot sign for the current one.
  assert.throws(() =>
    v.submitVotes(proof(target, vote(target, 1, 5), vote(target, 2))),
  );
  const cert = v.submitVotes(
    proof(target, vote(target, 2), departing, vote(target)),
  );
  assert.equal(cert.directProofVerified, true);
  assert.equal(cert.countedAccounts, 2);
  assert.deepEqual(cert.current, { signed: "60", total: "100", met: true });
  assert.deepEqual(cert.next, cert.current);
  assert.equal(v.verifyBlock(target).certificate, cert);
});

test("a single unit short in either epoch fails even above JS safe integer precision", () => {
  const unit = 10n ** 18n;
  const members = (gap) => [
    [1, 6n * unit - gap],
    [2, 4n * unit + gap],
  ];
  for (const [a, b] of [
    [0n, 1n],
    [1n, 0n],
    [0n, 0n],
  ]) {
    const v = load(epoch(7, members(a)), epoch(8, members(b)));
    const cert = v.submitVotes(proof(block(79)));
    assert.equal(cert.current.total, String(10n * unit));
    assert.equal(cert.next.signed, String(6n * unit - b));
    assert.equal(cert.current.met, a === 0n);
    assert.equal(cert.next.met, b === 0n);
    assert.equal(cert.directProofVerified, !a && !b);
  }
});

test("holds later epochs, retains the last result and catches up only in order", async () => {
  const v = load(epoch(7), epoch(8), epoch(9), epoch(10), epoch(11));
  const latest = v.submitVotes(proof(block(109)));
  assert.deepEqual(v.status(), { lastVerified: null, missingEpoch: "7" });
  const first = v.submitVotes(proof(block(78)));
  v.submitVotes(proof(block(74))); // Never move backward.
  assert.deepEqual(v.status(), { lastVerified: first, missingEpoch: "8" });
  v.submitVotes(proof(block(94)));
  v.releaseEpoch("10"); // Catch-up retains the already verified certificates.
  v.submitVotes(proof(block(85), vote(block(85), 2))); // Below threshold.
  assert.throws(() => v.verifyBlock(block(94)));
  assert.throws(() => v.verifyBlock(block(109)));
  let reads = 0;
  await assert.rejects(
    v.verifyAncestor(block(78), block(109), () => {
      reads++;
      return block(78);
    }),
  );
  assert.equal(reads, 0);
  assert.deepEqual(v.status(), { lastVerified: first, missingEpoch: "8" });
  v.submitVotes(proof(block(80)));
  assert.deepEqual(v.status(), { lastVerified: latest, missingEpoch: null });
  assert.equal(v.verifyBlock(block(109)).certificate, latest);
  assert.equal(v.verifyBlock(block(94)).kind, "direct");
});

test("rejects missing pins, foreign genesis, out-of-order and noncontiguous records", () => {
  const a = epoch(7),
    b = epoch(8);
  const pins = trust([a, b]);
  for (const change of [
    { epochDigests: [] },
    { epochDigests: [pins.epochDigests[0]] },
    { activationSlot: "073" },
    { activationEpoch: 7 },
    { shredVersion: 65536 },
  ])
    assert.throws(() => createFinalityVerifier({ ...pins, ...change }));
  const v = createFinalityVerifier(pins);
  assert.throws(() => v.addEpoch(b));
  v.addEpoch(a);
  assert.throws(() => v.submitVotes(proof(block(73))));
  for (const bad of [
    { ...b, genesisHash: id(55) },
    { ...b, firstSlot: "79" },
    { ...b, firstSlot: "81" },
    { ...b, epoch: "9" },
  ])
    assert.throws(() => load(a, bad));
  assert.throws(() => load({ ...a, firstSlot: "74" }, b));
  assert.throws(() => load({ ...a, lastSlot: "72" }, b));
});

test("the exact target, activated range, distinct identities and signatures are mandatory", () => {
  const v = load(epoch(7), epoch(8), epoch(9));
  const t = block(78);
  const good = vote(t);
  const damaged = vote(t, 2);
  damaged.signature[0] ^= 1;
  for (const invalid of [
    proof(block(72)),
    { ...proof(block(80)), epoch: "7" },
    { ...proof(t), epoch: "8" },
    { ...proof(t), votes: [] },
    proof(t, good, good),
    proof(t, vote(block(77))),
    proof(t, vote(block(78, 1))),
    proof(t, vote(t, 3)),
    proof(t, { ...good, voteAccount: id(2) }),
    proof(t, good, damaged), // Never accept a valid prefix, even at quorum.
  ]) {
    assert.throws(() => v.submitVotes(invalid));
    assert.equal(v.status().lastVerified, null);
  }
  v.submitVotes(proof(t, good));
  assert.throws(() => v.verifyBlock(block(78, 1)));
  assert.throws(() => v.verifyBlock({ ...t, transaction: "unverified" }));
  const result = v.verifyBlock(t);
  assert.equal(result.scope, "block-only");
  assert.equal(result.transactionInclusionVerified, false);
  assert.equal(result.genesisHash, genesisHash);
  assert.equal(result.revision, SIMD_0772.revision);
  assert.equal(result.draft, true);
});

test("pins, admitted records and returned tallies are immutable across release and reload", () => {
  const a = epoch(7),
    b = epoch(8);
  const pins = trust([a, b]);
  const v = createFinalityVerifier(pins);
  pins.epochDigests.fill("0".repeat(64));
  v.addEpoch(a);
  v.addEpoch(b);
  a.validators[0].publicKey.fill(0);
  b.validators[0].stake = "1";
  const submitted = proof(block(77));
  const cert = v.submitVotes(submitted);
  submitted.votes[0].signature.fill(0);
  assert.throws(() => {
    cert.current.signed = "0";
  });
  assert.throws(() => {
    cert.slot = "78";
  });
  v.releaseEpoch("7");
  v.releaseEpoch("8");
  assert.deepEqual(v.verifyBlock(block(77)).certificate.current, {
    signed: "60",
    total: "100",
    met: true,
  });
  assert.throws(() => v.submitVotes(proof(block(78))));
  assert.throws(() => v.addEpoch(a));
  v.addEpoch(epoch(7));
  assert.throws(() => v.addEpoch(b));
  v.addEpoch(epoch(8));
  assert.equal(v.submitVotes(proof(block(78))).directProofVerified, true);
});

test("ancestry checks every authenticated parent and never infers it from slot order", async () => {
  const v = load(epoch(7), epoch(8));
  const target = block(74),
    latest = block(79);
  v.submitVotes(proof(latest));
  v.submitVotes(proof(block(76)));
  assert.throws(() => v.verifyBlock(target));
  for (const reader of [
    null,
    () => latest,
    () => block(80),
    () => block(73),
    () => block(74, 6),
    () => block(76, 7),
    () => null,
  ])
    await assert.rejects(v.verifyAncestor(target, latest, reader));
  const seen = [];
  const result = await v.verifyAncestor(target, latest, async (child) => {
    seen.push(child.slot);
    return child.slot === "79" ? block(76) : target;
  });
  assert.deepEqual(seen, ["79", "76"]);
  assert.equal(result.kind, "ancestor");
  assert.equal(result.parentLinks, 2);
  assert.equal(result.certificate.slot, "79");
  assert.equal(result.blockId, target.blockId);
  assert.equal(result.transactionInclusionVerified, false);
});

test("ancestry rechecks earlier links when a direct proof arrives during replay", async () => {
  const v = load(epoch(7), epoch(8));
  v.submitVotes(proof(block(79)));
  await assert.rejects(
    v.verifyAncestor(block(74), block(79), async (child) => {
      if (child.slot === "79") return block(77);
      v.submitVotes(proof(block(77, 1)));
      return block(74);
    }),
  );
});

test("only a conflicting quorum proof halts further finality reports", () => {
  const v = load(epoch(7), epoch(8));
  const t = block(79),
    alternate = block(79, 1);
  v.submitVotes(proof(t));
  v.submitVotes(proof(t)); // A second proof for the same ID is harmless.
  v.submitVotes(proof(alternate, vote(alternate, 2)));
  assert.equal(v.verifyBlock(t).kind, "direct");
  assert.throws(() => v.submitVotes(proof(alternate)));
  assert.throws(() => v.verifyBlock(t));
  assert.throws(() => v.status());
  assert.throws(() => v.submitVotes(proof(block(78))));
});

test("ancestry cannot skip a slot with an intervening direct proof", async () => {
  const v = load(epoch(7), epoch(8), epoch(9), epoch(10));
  const first = block(75),
    middle = block(85),
    last = block(95);
  for (const target of [first, middle, last]) v.submitVotes(proof(target));
  assert.equal(v.verifyBlock(last).kind, "direct");
  await assert.rejects(v.verifyAncestor(first, last, () => first));
});
