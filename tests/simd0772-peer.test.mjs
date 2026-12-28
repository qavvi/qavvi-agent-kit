import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { votePeerRevision } from "qavvi-agent-kit/solana/vote-peer";
import { replayPeerCases } from "./fixtures/simd0772/peer/replay.mjs";

const dir = new URL("./fixtures/simd0772/", import.meta.url);
const load = name => JSON.parse(readFileSync(new URL(name, dir)));
const script = fileURLToPath(new URL("compare.mjs", dir));
const run = (args, input) =>
  spawnSync(process.execPath, [script, "--peer", ...args], { encoding: "utf8", input });
const peer = load("peer/inputs.json");
const cases = load("peer/cases.json");

test("the 44-byte corpus preserves the original signatures and has separate peer identities", () => {
  const draft = load("inputs.json");
  assert.equal(peer.revision, votePeerRevision);
  assert.notEqual(peer.revision, draft.revision);
  for (const key of ["publicKeys", "voteAccounts", "shredVersion", "genesisHash", "context"])
    assert.deepEqual(peer[key], draft[key]);
  assert.deepEqual(cases.slice(0, 7).map(({ peers, ...rest }) => rest), load("cases.json"));
  for (const [epoch, { datagrams, slot, blockId }] of Object.entries(draft.votes)) {
    const current = peer.votes[epoch];
    assert.equal(current.slot, slot);
    assert.equal(current.blockId, blockId);
    assert.equal(current.datagrams.length, 3);
    datagrams.forEach((source, i) => {
      const old = Buffer.from(source, "base64");
      const bytes = Buffer.from(current.datagrams[i], "base64");
      assert.equal(bytes.length, [1124, 1124, 304][i]);
      assert.equal(bs58.encode(old.subarray(44, 76)), peer.voteAccounts.B);
      assert.deepEqual(bytes.subarray(0, 44), old.subarray(0, 44));
      assert.deepEqual(bytes.subarray(44), old.subarray(76));
    });
  }
  for (const { records, peers } of cases) {
    for (const [epoch, rows] of Object.entries(records)) {
      assert.deepEqual(Object.keys(peers[epoch]).sort(), rows.map(([name]) => name).sort());
      for (const identity of Object.values(peers[epoch]))
        assert.ok(!Object.values(peer.voteAccounts).includes(identity));
    }
  }
});

test("replay the merged peer corpus without giving either client the expected trace", () => {
  const inputs = JSON.parse(run(["input"]).stdout);
  assert.deepEqual(inputs, {
    ...peer,
    cases: cases.map(({ steps, ...rest }) => ({
      ...rest, steps: steps.map(({ vote }) => ({ vote })),
    })),
  });
  const trace = run(["replay"]);
  assert.equal(trace.status, 0, trace.stderr);
  const expected = JSON.parse(run(["expected"]).stdout);
  assert.deepEqual(JSON.parse(trace.stdout), expected);
  const check = run(["check"], trace.stdout);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /8 case\(s\), 11 step\(s\) at 22a89cb/);
  expected.revision = load("inputs.json").revision;
  assert.match(run(["check"], JSON.stringify(expected)).stderr, /revision differs/);
  assert.throws(() => replayPeerCases({ ...inputs, revision: expected.revision }));
});

test("a later assignment cannot authorize a vote for an earlier slot", () => {
  const name = "peer-reassigned-to-different-voter";
  const inputs = JSON.parse(run(["input", name]).stdout);
  const { peers } = inputs.cases[0];
  assert.equal(peers[11].A, inputs.votes[11].identity);
  assert.equal(peers[12].B, inputs.votes[11].identity);
  const before = replayPeerCases(inputs).cases[0].steps[0];
  assert.deepEqual(before.current, [0, 100]);
  assert.deepEqual(before.next, [0, 100]);
  assert.equal(before.direct, false);
  // Positive control. Change only the trusted mapping and keep the signed
  // packets, stake, keys, peer identity and block exactly the same.
  peers[11] = peers[12];
  const changed = replayPeerCases(inputs);
  const after = changed.cases[0].steps[0];
  assert.deepEqual(after.current, [60, 100]);
  assert.deepEqual(after.next, [60, 100]);
  assert.equal(after.direct, true);
  const check = run(["check", name], JSON.stringify(changed));
  assert.equal(check.status, 1);
  assert.match(check.stderr, /step 1, current/);
});

test("a late packet uses the rank map for its slot across a key rotation", () => {
  const name = "late-proof-across-rotation";
  const trace = run(["replay", name]);
  assert.equal(trace.status, 0, trace.stderr);
  assert.deepEqual(JSON.parse(trace.stdout).cases[0].steps.map(s => [s.lastSlot, s.gap]), [
    ["1050", null], ["1050", "11"], ["1204", null],
  ]);
  assert.equal(run(["check", name], trace.stdout).status, 0);
  assert.equal(run(["check"], trace.stdout).status, 1);
});
