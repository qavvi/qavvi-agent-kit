// Vary only the delivery order and authenticated peer, never the packet bytes.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const load = file => JSON.parse(readFileSync(new URL(file, import.meta.url)));
const inputs = load("inputs.json");
const { records, peers } = load("cases.json").find(c => c.name === "rotation-at-threshold");
const identities = { ...peers[11], U: inputs.votes[10].identity };
assert.equal(new Set(Object.values(identities)).size, 3);
const orders = ["012", "021", "102", "120", "201", "210"];

function delivery(order, senders) {
  return {
    vote: 11,
    arrivals: Array.from(order, i => ({ packet: Number(i), identity: identities[senders[i]] })),
  };
}

const cases = [];
const expected = [];
const roles = ["A", "B", "U"];
for (const order of orders) {
  for (const x of roles) for (const y of roles) for (const z of roles) {
    const senders = x + y + z;
    const name = order + "-" + senders;
    cases.push({ name, records, peers, steps: [delivery(order, senders), delivery("012", "BBB")] });
    // A has a different key. U is absent from epoch 11. Only a full set
    // from B can count, no matter which packet arrives last.
    const partial = role => Number(senders.includes(role) && senders !== role.repeat(3));
    const unknown = [...senders].filter(role => role === "U").length;
    expected.push({
      name, direct: senders === "BBB", unknown,
      firstPending: partial("A") + partial("B"),
      retryPending: partial("A"),
      // If B already supplied packet 2 but lacked 0 or 1, a complete
      // retry finishes early. A collector may buffer the trailing repeat.
      early: z === "B" && senders !== "BBB",
    });
  }
}
assert.equal(new Set(cases.map(c => c.name)).size, 162);

export const packetOrders = { ...inputs, cases };

export function checkPacketOrders(trace) {
  assert.equal(trace.revision, inputs.revision);
  assert.equal(trace.cases.length, expected.length);
  let buffered = 0;
  for (const [i, want] of expected.entries()) {
    const got = trace.cases[i];
    assert.equal(got.name, want.name);
    assert.equal(got.steps.length, 2);
    for (const [step, { pending, ...observed }] of got.steps.entries()) {
      const direct = step === 1 || want.direct;
      const stake = [direct ? 60 : 0, 100];
      const label = want.name + " step " + (step + 1);
      assert.deepEqual(observed, {
        vote: 11, direct, current: stake, next: stake, gap: null,
        lastSlot: direct ? "1199" : null, unknownPeers: step === 0 ? want.unknown : 0,
      }, label);
      if (step === 1 && want.early && pending === want.retryPending + 1) buffered++;
      else assert.equal(pending, step === 0 ? want.firstPending : want.retryPending, label);
    }
  }
  return buffered;
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "input") {
    console.log(JSON.stringify(packetOrders));
  } else if (mode === "check") {
    const { replayPeerCases } = await import("./replay.mjs");
    const js = checkPacketOrders(replayPeerCases(packetOrders));
    const other = checkPacketOrders(JSON.parse(readFileSync(0, "utf8")));
    console.log("Matched stake and reporting across 162 schedules and 324 steps.");
    console.log("Trailing repeats buffered. JavaScript %d, second client %d.", js, other);
  } else {
    throw new Error("Usage: node packet-orders.mjs input|check");
  }
}
