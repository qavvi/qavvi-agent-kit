import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { peerVoteFixtures } from "../cli/vote-peer.mjs";
import { votePeerRevision } from "../src/capsules/vote-peer.js";

const cli = fileURLToPath(new URL("../cli/vote-peer.mjs", import.meta.url));
const [passing, short] = peerVoteFixtures();
function run(status, ...args) {
  const result = spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8",
    timeout: 15000,
  });
  assert.equal(result.status, status, result.stderr);
  if (status === 1) {
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Peer vote verification failed\.|^Usage:/);
    assert.doesNotMatch(result.stderr, /secret|at .*\.mjs/);
    return;
  }
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}
function files(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-peer-votes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const evidence = join(dir, "proof.json");
  const pins = join(dir, "trust.json");
  function submit(command, status, input, trust) {
    for (const [path, data] of [
      [evidence, input],
      [pins, trust],
    ])
      writeFileSync(
        path,
        typeof data === "string" || Buffer.isBuffer(data)
          ? data
          : JSON.stringify(data, null, 2),
      );
    return run(status, command, evidence, pins);
  }
  return {
    dir,
    evidence,
    pins,
    verify: (status, { proof, trust }) =>
      submit("verify", status, proof, trust),
    replay: (status, { bundle, trust }) =>
      submit("replay", status, bundle, trust),
  };
}

test("offline peer CLI demo replays exact datagrams at both quorum boundaries", () => {
  const result = run(0, "--demo");
  assert.equal(result.revision, votePeerRevision);
  assert.equal(result.synthetic, true);
  assert.equal(result.headerBytes, 44);
  assert.deepEqual(result.datagramBytes, [1124, 1124, 304]);
  assert.equal(result.networkActivationVerified, false);
  assert.equal(result.epochContinuityVerified, false);
  assert.equal(result.transactionInclusionVerified, false);
  assert.deepEqual(
    result.cases.map((p) => [
      p.current.signed,
      p.next.signed,
      p.directProofVerified,
    ]),
    [
      ["60", "60", true],
      ["60", "59", false],
    ],
  );
});

test("offline fixture is reproducible, contains only public data and replays with distinct exit codes", (t) => {
  const { verify } = files(t);
  const fixture = run(0, "--fixture");
  assert.deepEqual(fixture, passing);
  assert.doesNotMatch(JSON.stringify(fixture), /secretKey|privateKey|seed/);
  assert.equal(
    fixture.trust.rankDigest,
    "0b43e036867688f415e2042b7d9a8ea70ff3cacefd1995f39a873cfe30d73ca8",
  );
  const result = verify(0, fixture);
  assert.equal(result.directProofVerified, true);
  assert.equal(result.scope, "direct-proof-only");
  assert.equal(result.current.total, "100");
  assert.equal(result.countedAccounts, 2);
  const failed = verify(2, short);
  assert.equal(failed.directProofVerified, false);
  assert.equal(failed.next.signed, "59");
});

test("offline verification keeps pins and targets independent from proof data", (t) => {
  const { verify } = files(t);
  verify(1, { ...passing, trust: short.trust });
  verify(1, {
    ...passing,
    trust: { ...passing.trust, slot: "9007199254740998" },
  });
  verify(1, {
    ...passing,
    trust: { ...passing.trust, rankDigest: passing.trust.epochDigest },
  });
  verify(1, { ...passing, proof: { ...passing.proof, ...passing.trust } });
  const misattributed = structuredClone(passing);
  misattributed.proof.packets[0].identity = passing.proof.packets[3].identity;
  verify(1, misattributed);
  const changed = structuredClone(passing);
  const data = Buffer.from(changed.proof.packets[0].bytes, "base64");
  data[44] ^= 1;
  changed.proof.packets[0].bytes = data.toString("base64");
  verify(1, changed);
});

test("offline verification rejects duplicate JSON fields, extra bytes, symlinks and malformed files", (t) => {
  const { dir, evidence, pins, verify } = files(t);
  const trust = JSON.stringify(passing.trust);
  verify(1, { ...passing, trust: '{"slot":"different",' + trust.slice(1) });
  verify(1, { ...passing, trust: trust + " ".repeat(4096) });
  verify(1, { ...passing, proof: Buffer.from([0xff, 0x01]) });
  verify(1, { ...passing, proof: "secret" });
  const extra = structuredClone(passing);
  extra.proof.packets[0].bytes += "=";
  verify(1, extra);
  const alias = join(dir, "alias.json");
  writeFileSync(evidence, JSON.stringify(passing.proof));
  symlinkSync(evidence, alias);
  run(1, "verify", alias, pins);
  run(1, "verify", dir, pins);
  run(1, "--demo", "unexpected");
});

test("peer replay fixture checks the original public datagrams from the pinned activation", (t) => {
  const { replay } = files(t);
  const fixture = run(0, "--replay-fixture");
  const { record, next, rankMap, packets } = passing.proof;
  const { revision, shredVersion, slot, blockId } = passing.trust;
  assert.deepEqual(fixture.bundle, {
    revision,
    epochs: [record, next],
    proofs: [{ epoch: record.epoch, slot, blockId, rankMap, packets }],
  });
  assert.deepEqual(fixture.trust, {
    revision,
    genesisHash: record.genesisHash,
    shredVersion,
    activationEpoch: record.epoch,
    activationSlot: record.firstSlot,
    epochDigests: [passing.trust.epochDigest, passing.trust.nextDigest],
    rankDigests: [passing.trust.rankDigest],
    slot,
    blockId,
  });
  assert.doesNotMatch(JSON.stringify(fixture), /secretKey|privateKey|seed/);
  const result = replay(0, fixture);
  assert.equal(result.source, "caller-supplied");
  assert.equal(result.revision, votePeerRevision);
  assert.equal(result.scope, "block-only");
  assert.equal(result.slot, slot);
  assert.equal(result.blockId, blockId);
  assert.equal(result.epochContinuityVerified, true);
  assert.equal(result.networkActivationVerified, false);
  assert.equal(result.transportAuthenticated, false);
  assert.equal(result.transactionInclusionVerified, false);
  assert.equal(result.trace.length, 1);
  assert.equal(result.trace[0].epoch, record.epoch);
  assert.equal(result.trace[0].lastVerifiedSlot, slot);
  assert.equal(result.trace[0].missingEpoch, null);
});

test("peer replay fails without a trace for substituted pins, targets or insufficient stake", (t) => {
  const { replay } = files(t);
  const { bundle, trust } = run(0, "--replay-fixture");
  for (const change of [
    { rankDigests: [passing.trust.epochDigest] },
    { epochDigests: [passing.trust.epochDigest, short.trust.nextDigest] },
    { activationEpoch: "8" },
    { slot: bundle.epochs[0].firstSlot },
    { blockId: trust.genesisHash },
    { source: "secret" },
  ])
    replay(1, { bundle, trust: { ...trust, ...change } });
  for (const change of [{ trust }, { source: "secret" }, { slot: trust.slot }])
    replay(1, { bundle: { ...bundle, ...change }, trust });
  // Both pins now match the altered records, but E+1 has only 59% stake.
  bundle.epochs[1] = short.proof.next;
  trust.epochDigests[1] = short.trust.nextDigest;
  replay(1, { bundle, trust });
});

test("peer replay uses bounded strict JSON files for evidence and trust", (t) => {
  const { dir, pins, evidence, replay } = files(t);
  const { bundle, trust } = run(0, "--replay-fixture");
  const json = JSON.stringify(trust);
  replay(1, { bundle, trust: '{"slot":"secret",' + json.slice(1) });
  replay(1, { bundle, trust: json + " ".repeat(64 * 1024) });
  replay(1, {
    bundle: '{"proofs":[],' + JSON.stringify(bundle).slice(1),
    trust,
  });
  writeFileSync(evidence, JSON.stringify(bundle));
  const alias = join(dir, "alias.json");
  symlinkSync(pins, alias);
  run(1, "replay", evidence, alias);
  run(1, "replay", evidence);
  run(1, "--replay-fixture", "unexpected");
});
