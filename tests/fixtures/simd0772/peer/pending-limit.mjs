// Reuse the signed votes and B's authenticated peer in each vote's own epoch.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = file => JSON.parse(readFileSync(new URL(file, import.meta.url)));
const inputs = load("inputs.json");
const { records, peers } = load("cases.json").find(c => c.name === "late-proof-across-rotation");
const name = "repeat-at-pending-limit";

function delivery(vote, packets) {
  return {
    vote,
    arrivals: packets.map(packet => ({ packet, identity: peers[vote].B })),
  };
}

export const pendingLimit = {
  ...inputs,
  cases: [{
    name, records, peers, maxPending: 1,
    steps: [
      delivery(10, [0, 1, 2]),
      delivery(12, [0, 1, 2]),
      delivery(12, [2]),
      delivery(11, [0, 1]),
      delivery(12, [0, 1]),
      delivery(11, [2]),
      delivery(11, [0, 1]),
    ],
  }],
};

export function checkPendingLimit(js, rust) {
  const expected = load("pending-limit.json");
  const trace = steps => ({ revision: inputs.revision, cases: [{ name, steps }] });
  assert.deepEqual(js, trace(expected.javascript), "JavaScript pending limit trace");
  assert.deepEqual(rust, trace(expected.rust), "Rust pending limit trace");
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "input") {
    console.log(JSON.stringify(pendingLimit));
  } else if (mode === "check") {
    const { replayPeerCases } = await import("./replay.mjs");
    checkPendingLimit(replayPeerCases(pendingLimit), JSON.parse(readFileSync(0, "utf8")));
    console.log("Matched 7 steps at limit 1. JavaScript reports slot 1204 at step 6 and Rust at step 7.");
  } else {
    throw new Error("Usage: node pending-limit.mjs input|check");
  }
}
