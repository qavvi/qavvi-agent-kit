import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import bs58 from "bs58";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  createFinalityVerifier,
  finalityEpochDigest,
} from "../src/capsules/finality.js";
import {
  createPeerVoteCollector,
  decodePeerVoteChunk,
  peerRankDigest,
  verifyPeerVoteProof,
  votePeerRevision,
} from "../src/capsules/vote-peer.js";

const key = (n) => bs58.encode(Buffer.alloc(32, n));
const genesisHash = key(101);
const slot = "9007199254740999",
  blockId = key(99),
  shredVersion = 0x8123;
const keys = Array.from({ length: 5 }, (_, i) =>
  ml_dsa44.keygen(Buffer.alloc(32, i + 1)),
);
const validator = (n, stake, keyIndex = n) => ({
  voteAccount: key(20 + n),
  stake: String(stake),
  publicKey: keys[keyIndex].publicKey,
});
const current = {
  genesisHash,
  epoch: "9",
  firstSlot: String(BigInt(slot) - 99n),
  lastSlot: slot,
  validators: [validator(0, 40), validator(1, 20), validator(2, 40)],
};
// Account 0 rotates its key. Vote accounts 2 and 3 do not carry over.
const next = {
  genesisHash,
  epoch: "10",
  firstSlot: String(BigInt(slot) + 1n),
  lastSlot: String(BigInt(slot) + 100n),
  validators: [validator(0, 30, 4), validator(1, 30), validator(3, 40)],
};
const peer = (n) => key(n + 10);
function pin(record, peers = [0, 1, 2]) {
  const epochDigest = finalityEpochDigest(record);
  const rankMap = record.validators.map(({ voteAccount }, i) => ({
    identity: peer(peers[i]),
    voteAccount,
  }));
  return {
    record,
    epochDigest,
    rankMap,
    rankDigest: peerRankDigest(epochDigest, rankMap),
    shredVersion,
  };
}
const source = pin(current);
const future = pin(next, [1, 0, 3]);

// Independent 44-byte wire writer. Only the slot and block ID are signed.
function sign(index, at = slot, context = "ALPENGLOW_PQF") {
  const message = Buffer.alloc(40);
  message.writeBigUInt64LE(BigInt(at));
  message.set(bs58.decode(blockId), 8);
  const signature = ml_dsa44.sign(message, keys[index].secretKey, {
    context: Buffer.from(context),
    extraEntropy: false,
  });
  return [0, 1080, 2160].map((start, i) =>
    Buffer.concat([
      Buffer.from([2, i, 0x23, 0x81]),
      message,
      signature.subarray(start, start + 1080),
    ]),
  );
}
const a = sign(0),
  b = sign(1),
  c = sign(2),
  aNext = sign(4, next.firstSlot);
const wrongContext = sign(0, slot, "ALPENGLOW_PQ_POP");
for (const k of keys) k.secretKey.fill(0);
const change = (frame, at) => {
  const copy = Buffer.from(frame);
  copy[at] ^= 1;
  return copy;
};
const packets = (frames, identity) =>
  frames.map((bytes) => ({ identity, bytes }));
const evidence = [...packets(a, peer(0)), ...packets(b, peer(1))];
const proof = {
  slot,
  blockId,
  next,
  nextDigest: future.epochDigest,
  packets: evidence,
};
const verify = (patch = {}) =>
  verifyPeerVoteProof(source, { ...proof, ...patch });

test("merged QUIC wire has three exact lengths and no transmitted vote account", () => {
  assert.equal(votePeerRevision, "22a89cbdb526db9f08ec05e5cc3f813ade5e5568");
  assert.deepEqual(
    a.map((f) => f.length),
    [1124, 1124, 304],
  );
  const frame = Buffer.from(a[2]);
  const chunk = decodePeerVoteChunk(frame, shredVersion);
  frame.fill(0);
  assert.deepEqual(chunk, {
    version: 2,
    chunkIndex: 2,
    shredVersion,
    slot,
    blockId,
    signatureChunk: Uint8Array.from(a[2].subarray(44)),
  });
  const malformed = [
    null,
    0,
    [...a[0]],
    change(a[0], 0),
    change(a[2], 1),
    change(a[1], 2),
    change(a[1], 3),
    a[0].subarray(0, 304),
    Buffer.concat([a[2], Buffer.alloc(820)]),
    ...a.flatMap((f) => [
      f.subarray(0, -1),
      Buffer.concat([f, Buffer.of(0)]),
      Buffer.concat([f.subarray(0, 44), Buffer.alloc(32, 12), f.subarray(44)]),
    ]),
  ];
  const collector = createPeerVoteCollector(source);
  for (const frame of malformed) {
    assert.throws(() => decodePeerVoteChunk(frame, shredVersion));
    assert.deepEqual(collector.push(peer(0), frame), {
      status: "dropped",
      reason: "invalid",
    });
  }
  assert.equal(collector.pending, 0);
  for (const value of [-1, 65536, 0.3, NaN, undefined, "0"]) {
    assert.throws(() => decodePeerVoteChunk(a[0], value));
    assert.throws(() =>
      createPeerVoteCollector({ ...source, shredVersion: value }),
    );
  }
});

test("independent OpenSSL signature fixture survives the 76 to 44 byte header migration", () => {
  const fixture = JSON.parse(
    readFileSync(new URL("./fixtures/simd0772-vote.json", import.meta.url)),
  );
  const record = {
    genesisHash,
    epoch: "8",
    firstSlot: fixture.slot,
    lastSlot: fixture.slot,
    validators: [
      {
        voteAccount: fixture.voteAccount,
        publicKey: Buffer.from(fixture.publicKeyBase64, "base64"),
        stake: "10",
      },
    ],
  };
  const collector = createPeerVoteCollector({
    ...pin(record),
    shredVersion: fixture.shredVersion,
  });
  let result;
  for (const chunk of fixture.chunksBase64) {
    const legacy = Buffer.from(chunk, "base64");
    assert.equal(collector.push(peer(0), legacy).reason, "invalid");
    result = collector.push(
      peer(0),
      Buffer.concat([legacy.subarray(0, 44), legacy.subarray(76)]),
    );
  }
  assert.equal(result.status, "complete");
  assert.equal(result.vote.blockId, fixture.blockId);
  assert.equal(result.vote.voteAccount, fixture.voteAccount);
  assert.equal(result.vote.slot, fixture.slot);
});

test("pin covers epoch, network, slot range, every validator and peer assignment", () => {
  const { rankMap, rankDigest, epochDigest } = source;
  assert.equal(peerRankDigest(epochDigest, [...rankMap].reverse()), rankDigest);
  assert.notEqual(peerRankDigest(future.epochDigest, rankMap), rankDigest);
  const rotated = pin(current, [1, 0, 2]);
  assert.notEqual(rotated.rankDigest, rankDigest);
  for (const patch of [
    { rankDigest: rotated.rankDigest },
    { rankMap: rotated.rankMap },
    { epochDigest: future.epochDigest },
    { record: { ...current, firstSlot: "1" } },
    { record: { ...current, genesisHash: key(2) } },
    {
      record: {
        ...current,
        validators: [validator(0, 41), validator(1, 19), validator(2, 40)],
      },
    },
    {
      record: {
        ...current,
        validators: [validator(0, 40), validator(1, 20, 0), validator(2, 40)],
      },
    },
    { rankMap, extra: true },
  ])
    assert.throws(() => createPeerVoteCollector({ ...source, ...patch }));
  for (const rows of [
    rankMap.slice(1),
    [...rankMap.slice(1), { ...rankMap[0], voteAccount: key(50) }],
  ])
    assert.throws(() =>
      createPeerVoteCollector({
        ...source,
        rankMap: rows,
        rankDigest: peerRankDigest(epochDigest, rows),
      }),
    );
  for (const rows of [
    [],
    null,
    new Array(4097),
    new Array(1),
    [rankMap[0], { ...rankMap[0], voteAccount: key(30) }],
    [rankMap[0], { ...rankMap[0], identity: peer(5) }],
    [{ ...rankMap[0], identity: "x" }],
    [{ ...rankMap[0], voteAccount: "invalid" }],
    [{ ...rankMap[0], other: 1 }],
  ])
    assert.throws(() => peerRankDigest(epochDigest, rows));
  for (const sources of [
    [],
    [source, source],
    [future, source],
    [source, { ...future, shredVersion: 1 }],
    [source, pin({ ...next, genesisHash: key(32) })],
    [source, pin({ ...next, firstSlot: slot })],
    [source, pin({ ...next, epoch: "11" })],
  ])
    assert.throws(() => createPeerVoteCollector(sources));
});

test("late chunks resolve by vote slot through pinned identity reassignment and key rotation", () => {
  const mutable = structuredClone([source, future]);
  const collector = createPeerVoteCollector(mutable);
  mutable[0].rankMap[0].identity = peer(3);
  mutable[0].record.validators[0].publicKey.fill(0);
  const first = Buffer.from(a[2]);
  assert.equal(collector.push(peer(0), first).status, "pending");
  first.fill(0);
  assert.equal(collector.push(peer(3), a[0]).reason, "unknown-peer");
  assert.equal(collector.push(peer(2), aNext[0]).reason, "unknown-peer");
  assert.equal(collector.push(peer(1), aNext[0]).status, "pending");
  assert.equal(collector.push(peer(1), aNext[2]).status, "pending");
  const early = collector.push(peer(1), aNext[1]);
  assert.equal(early.status, "complete");
  assert.equal(early.epoch, "10");
  assert.equal(early.vote.voteAccount, current.validators[0].voteAccount);
  assert.equal(collector.push(peer(0), a[0]).status, "pending");
  const late = collector.push(peer(0), a[1]);
  assert.equal(late.status, "complete");
  assert.equal(late.epoch, "9");
  assert.equal(late.vote.voteAccount, early.vote.voteAccount);
  assert.equal(
    createPeerVoteCollector(source).push(peer(1), aNext[2]).reason,
    "wrong-epoch",
  );
  assert.equal(collector.pending, 0);
});

test("distinct accounts, blocks and slots cannot splice votes, even with reused buffers", () => {
  const collector = createPeerVoteCollector(source);
  collector.push(peer(0), a[0]);
  collector.push(peer(0), change(a[1], 4));
  collector.push(peer(0), change(a[1], 12));
  collector.push(peer(1), a[1]);
  collector.push(peer(1), a[2]);
  assert.equal(collector.pending, 4);
  assert.equal(collector.push(peer(1), a[0]).reason, "signature");
  assert.equal(collector.push(peer(0), a[1]).status, "pending");
  assert.equal(collector.push(peer(0), a[2]).status, "complete");
  assert.equal(collector.push(peer(0), a[1]).reason, "duplicate");
  collector.clear();
  assert.equal(collector.pending, 0);
  for (const frames of [
    wrongContext,
    [a[0], a[1], change(a[2], 44)],
    a.map((f) => change(f, 12)),
  ]) {
    assert.equal(collector.push(peer(0), frames[0]).status, "pending");
    assert.equal(collector.push(peer(0), frames[1]).status, "pending");
    assert.equal(collector.push(peer(0), frames[2]).reason, "signature");
  }
  assert.equal(collector.pending, 0);
  for (const f of a) collector.push(peer(0), f);
  assert.equal(collector.push(peer(0), a[1]).reason, "duplicate");
});

test("bounded FIFO drops conflicting partials and duplicates do not refresh age", () => {
  for (const n of [0, -1, 4097, 1.5, NaN])
    assert.throws(() => createPeerVoteCollector(source, n));
  const collector = createPeerVoteCollector(source, 2);
  collector.push(peer(0), a[0]);
  collector.push(peer(1), b[0]);
  assert.equal(collector.push(peer(0), a[0]).reason, "duplicate");
  assert.equal(collector.push(peer(2), c[0]).evicted, true);
  assert.equal(collector.push(peer(1), change(b[0], 44)).reason, "conflict");
  assert.equal(collector.pending, 1);
  assert.equal(collector.push(peer(0), a[1]).evicted, false);
  assert.equal(collector.push(peer(0), a[2]).status, "pending");
  assert.equal(collector.push(peer(0), a[0]).status, "complete");
});

test("both complete stake totals matter, including absent validators and nonvoters", () => {
  const result = verify({ packets: [...evidence].reverse() });
  assert.equal(result.directProofVerified, true);
  assert.equal(result.countedAccounts, 2);
  assert.deepEqual(result.current, { signed: "60", total: "100", met: true });
  assert.deepEqual(result.next, result.current);
  const narrow = {
    ...next,
    validators: [validator(0, 29, 4), validator(1, 30), validator(3, 41)],
  };
  const shortage = verify({
    next: narrow,
    nextDigest: finalityEpochDigest(narrow),
  });
  assert.equal(shortage.directProofVerified, false);
  assert.deepEqual(shortage.current, result.current);
  assert.deepEqual(shortage.next, { signed: "59", total: "100", met: false });
  const withDeparted = verify({
    packets: [...packets(a, peer(0)), ...packets(c, peer(2))],
  });
  assert.equal(withDeparted.countedAccounts, 1);
  assert.equal(withDeparted.current.signed, "40");
  assert.equal(withDeparted.next.signed, "30");
  assert.equal(withDeparted.directProofVerified, false);
});

test("strict proof rejects malformed or duplicate packets, stale pins and different targets", () => {
  for (const patch of [
    { nextDigest: source.epochDigest },
    { slot: next.firstSlot },
    { slot: "0" + slot },
    { blockId: key(5) },
    { next: current, nextDigest: source.epochDigest },
    { packets: [] },
    { packets: [].concat(...Array(4).fill(evidence)) },
    { packets: new Array(3) },
    { packets: evidence.slice(1) },
    { packets: [evidence[0], evidence[3], evidence[1]] },
    { packets: [...evidence.slice(0, 3), ...evidence.slice(0, 3)] },
    { packets: [evidence[0], evidence[0], evidence[1]] },
    {
      packets: [
        evidence[0],
        { identity: peer(0), bytes: change(a[0], 120) },
        evidence[1],
      ],
    },
    {
      packets: [{ ...evidence[0], voteAccount: key(21) }, ...evidence.slice(1)],
    },
    { packets: packets(a, peer(1)) },
    { packets: packets(a, peer(3)) },
    { packets: packets(wrongContext, peer(0)) },
  ])
    assert.throws(() => verify(patch));
});

test("verified streaming votes feed the existing continuity verifier", () => {
  const collector = createPeerVoteCollector(source);
  const verifier = createFinalityVerifier({
    genesisHash,
    shredVersion,
    activationEpoch: "9",
    activationSlot: current.firstSlot,
    epochDigests: [source.epochDigest, future.epochDigest],
  });
  verifier.addEpoch(current);
  verifier.addEpoch(next);
  const votes = [];
  for (const { identity, bytes } of evidence) {
    const result = collector.push(identity, bytes);
    if (result.status === "complete") votes.push(result.vote);
  }
  const submitted = { slot, blockId, epoch: "9", votes };
  assert.throws(
    () => verifier.submitVotes({ ...submitted, votes: [votes[0], votes[0]] }),
    /Duplicate/,
  );
  assert.deepEqual(verifier.submitVotes(submitted), verify());
  assert.equal(
    verifier.verifyBlock({ slot, blockId }).transactionInclusionVerified,
    false,
  );
});
