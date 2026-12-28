import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import { votePeerRevision } from "qavvi-agent-kit/solana/vote-peer";
import { replayPeerCases } from "./fixtures/simd0772/peer/replay.mjs";
import { checkPacketOrders, packetOrders } from "./fixtures/simd0772/peer/packet-orders.mjs";
import { checkPendingLimit, pendingLimit } from "./fixtures/simd0772/peer/pending-limit.mjs";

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
      ...rest, steps: steps.map(({ vote, arrivals }) => arrivals ? { vote, arrivals } : { vote }),
    })),
  });
  const trace = run(["replay"]);
  assert.equal(trace.status, 0, trace.stderr);
  const expected = JSON.parse(run(["expected"]).stdout);
  assert.deepEqual(JSON.parse(trace.stdout), expected);
  const check = run(["check"], trace.stdout);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /10 case\(s\), 19 step\(s\) at 22a89cb/);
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

test("a split vote stays separate until the missing packet arrives from the correct peer", () => {
  const name = "split-vote-and-retransmit";
  const inputs = JSON.parse(run(["input", name]).stdout);
  const { steps } = inputs.cases[0];
  const trace = replayPeerCases(inputs);
  assert.deepEqual(trace.cases[0].steps.map(s => [s.pending, s.current[0], s.next[0]]), [
    [2, 0, 0], [1, 60, 60], [0, 60, 60], [0, 60, 60],
  ]);
  // Substitute only the sender of packet 1. With all three from B, the
  // verifier can count B immediately without waiting for the retry.
  steps[0].arrivals[2].identity = peer.votes[11].identity;
  assert.equal(replayPeerCases(inputs).cases[0].steps[0].direct, true);
  trace.cases[0].steps[0].pending = 1;
  assert.match(run(["check", name], JSON.stringify(trace)).stderr, /step 1, pending/);
});

test("a peer known only in epoch 10 cannot fill the epoch 11 gap", () => {
  const name = "unknown-peer-at-epoch-gap";
  const inputs = JSON.parse(run(["input", name]).stdout);
  const { peers, steps } = inputs.cases[0];
  const late = steps[2].arrivals;
  assert.equal(late[2].identity, peers[10].B);
  const trace = replayPeerCases(inputs);
  const [before, after] = trace.cases[0].steps.slice(-2);
  assert.deepEqual([before.lastSlot, before.gap, before.unknownPeers], ["1050", "11", 1]);
  assert.deepEqual([after.lastSlot, after.gap, after.unknownPeers], ["1204", null, 0]);
  delete before.unknownPeers;
  assert.match(run(["check", name], JSON.stringify(trace)).stderr, /step 3, unknownPeers/);
  late[2].identity = peers[11].B;
  assert.equal(replayPeerCases(inputs).cases[0].steps[2].lastSlot, "1204");
});

test("malformed packet schedules fail instead of falling back to the full vote", () => {
  const inputs = JSON.parse(run(["input", "rotation-at-threshold"]).stdout);
  const identity = peer.votes[11].identity;
  for (const arrivals of [null, [], {}, [{ packet: 3, identity }], [{ packet: "0", identity }],
    [{ packet: 1 }], [{ packet: 0, identity: "bad" }], [[0, identity]]]) {
    inputs.cases[0].steps[0].arrivals = arrivals;
    assert.throws(() => replayPeerCases(inputs));
  }
  inputs.cases[0].steps = [{ vote: 11, arrival: [] }];
  assert.throws(() => replayPeerCases(inputs));
});

test("even an unknown peer must be tested with the stated packet, slot and block", () => {
  const inputs = JSON.parse(run(["input", "rotation-at-threshold"]).stdout);
  inputs.cases[0].steps = [{ vote: 11, arrivals: [{ packet: 0, identity: peer.votes[10].identity }] }];
  assert.equal(replayPeerCases(inputs).cases[0].steps[0].unknownPeers, 1);
  for (const offset of [1, 4, 12]) {
    const datagram = Buffer.from(peer.votes[11].datagrams[0], "base64");
    datagram[offset] ^= 1;
    inputs.votes[11].datagrams[0] = datagram.toString("base64");
    assert.throws(() => replayPeerCases(inputs));
  }
});

test("all packet orders isolate voters, recover on retry and never add stake twice", () => {
  const result = replayPeerCases(packetOrders);
  assert.equal(result.cases.length, 162);
  assert.equal(result.cases.filter(c => c.steps[0].direct).length, 6);
  assert.equal(checkPacketOrders(result), 0);
  const row = result.cases.find(c => c.name === "201-AUB");
  // Packet 2 from B was buffered before the retry. A receiver may
  // keep that packet again after completing B, but never count it twice.
  const [split, retry] = row.steps;
  assert.equal(retry.pending, 1);
  retry.pending = 2;
  assert.equal(checkPacketOrders(result), 1);
  retry.pending = 3;
  assert.throws(() => checkPacketOrders(result), /201-AUB step 2/);
  retry.pending = 1;
  split.direct = true;
  assert.throws(() => checkPacketOrders(result), /201-AUB step 1/);
  split.direct = false;
  retry.next[0] *= 2;
  assert.throws(() => checkPacketOrders(result), /201-AUB step 2/);
});

test("the one-vote limit replays B's repeats and retries in order", () => {
  const [{ maxPending, steps }] = pendingLimit.cases;
  assert.equal(maxPending, 1);
  assert.deepEqual(steps.map(({ vote, arrivals }) => {
    for (const { identity } of arrivals) assert.equal(identity, peer.votes[vote].identity);
    return [vote, arrivals.map(a => a.packet)];
  }), [
    [10, [0, 1, 2]], [12, [0, 1, 2]], [12, [2]], [11, [0, 1]],
    [12, [0, 1]], [11, [2]], [11, [0, 1]],
  ]);
});

test("the one-vote replay rejects invalid limits and implicit packet arrivals", () => {
  const inputs = structuredClone(pendingLimit);
  const [scenario] = inputs.cases;
  for (const limit of [0, 2, "1", null]) {
    scenario.maxPending = limit;
    assert.throws(() => replayPeerCases(inputs), /Expected maxPending of 1/);
  }
  scenario.maxPending = 1;
  delete scenario.steps[0].arrivals;
  assert.throws(() => replayPeerCases(inputs), /maxPending requires arrivals/);
});

test("the pending limit checker pins each client's counters and gap recovery", () => {
  const js = replayPeerCases(pendingLimit);
  const { rust: steps } = load("peer/pending-limit.json");
  const rust = { revision: votePeerRevision, cases: [{ name: "repeat-at-pending-limit", steps }] };
  checkPendingLimit(js, rust);

  const observed = js.cases[0].steps;
  assert.deepEqual(steps.map(s => s.vote), observed.map(s => s.vote));
  assert.deepEqual(observed.map(s => s.pending), [0, 0, 0, 1, 1, 0, 0]);
  assert.deepEqual(steps.map(s => s.pending), [0, 0, 1, 1, 0, 1, 0]);
  assert.deepEqual(steps.map(s => s.refused), [0, 0, 0, 2, 0, 0, 0]);
  assert.ok([...observed, ...steps].every(s => s.unknownPeers === 0));
  assert.deepEqual(observed.slice(-2).map(s => [s.lastSlot, s.gap]), [["1204", null], ["1204", null]]);
  assert.deepEqual(steps.slice(-2).map(s => [s.lastSlot, s.gap]), [["1050", "11"], ["1204", null]]);

  observed[2].pending = 1;
  assert.throws(() => checkPendingLimit(js, rust), /JavaScript pending limit trace/);
  observed[2].pending = 0;
  steps[3].refused = 1;
  assert.throws(() => checkPendingLimit(js, rust), /Rust pending limit trace/);
});
