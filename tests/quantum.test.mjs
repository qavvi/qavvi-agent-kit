import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { readFileSync } from "node:fs";
import { edgenetGenesis } from "../src/capsules/edgenet.js";
import {
  measureQuantumTransactions as measure,
  compareQuantumTransactions as compare,
  simulateQuantumBudget as simulate,
} from "qavvi-agent-kit/solana/quantum";

const json = (file) =>
  JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const archived = json("../benchmarks/edgenet-001.json")
  .attempts.filter((a) => a.scheme === "mlDsa44")
  .map((a) => a.record);
const native = json("../benchmarks/readiness-transfer.json");
const before = json(
  "../examples/quantum-readiness/evidence/rpc/02-transfer.json",
);
const after = json(
  "../examples/quantum-readiness/benchmarks/first-vector-536145689.json",
).raw;
const swap = json("../examples/quantum-readiness/evidence/rpc/06-swap.json");
const priorState = json("./fixtures/vector/06-swap-prior.json");
const swapPolicy = json("./fixtures/vector/06-swap-policy.json");
const wire = (r) => Buffer.from(r.transaction[0], "base64");

beforeEach((t) =>
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network request"),
  ),
);

test("the complete native archive verifies with 32 unique authorizations", () => {
  const m = measure(archived, {
    minSamples: 32,
    requireAuthorization: true,
    maxUnits: 165,
  });
  assert.equal(m.authorizationVerified, true);
  assert.equal(m.reports.length, 32);
  assert.equal(m.budget.min, 150);
  assert.equal(m.budget.p95, 150);
  assert.equal(m.budget.recommendedLimit, 165);
  assert.ok(m.passes);
  const split = compare(archived.slice(0, 16), archived.slice(16), {
    minSamples: 16,
    requireAuthorization: true,
  });
  assert.equal(split.stageDeltas, null);
  assert.equal(split.medianDelta, 0);
  assert.equal(split.authorizationVerified, true);
  assert.equal(split.passes, true);
});

test("CU gates do not promote an unpinned Vector measurement to an authorization", () => {
  const m = measure([before, after], { minSamples: 2 });
  assert.equal(m.budget.recommendedLimit, 184745);
  assert.ok(m.passes);
  assert.equal(m.authorizationVerified, false);
  assert.throws(
    () => measure([before, after], { requireAuthorization: true }),
    /trusted/,
  );
  const c = compare([before], [after]);
  assert.equal(c.passes, true);
  assert.equal(c.authorizationVerified, false);
  assert.equal(c.medianDelta, -891);
  assert.deepEqual(
    c.stageDeltas.map((d) => [d.stage, d.medianDelta, d.p95Delta]),
    [
      ["verify", -891, -891],
      ["advance", 0, 0],
      ["passthrough", 0, 0],
    ],
  );
  assert.equal(compare([after], [before]).passes, false);
  assert.equal(
    compare([after], [before], { maxRegressionBps: 54 }).passes,
    true,
  );
  assert.equal(
    compare([after], [before], { maxRegressionBps: 53 }).passes,
    false,
  );
  assert.equal(compare([before], [after], { minSamples: 2 }).passes, false);
  assert.throws(
    () => compare([before], [after], { requireAuthorization: true }),
    /trusted/,
  );
});

test("swap pins must be supplied independently and align with every entry", () => {
  const checks = [{ priorState, swapPolicy, expectedWire: wire(swap) }];
  const m = measure([swap], {
    checks,
    requireAuthorization: true,
    maxUnits: 257176,
  });
  assert.equal(m.authorizationVerified, true);
  assert.ok(m.reports[0].swapPolicyMatched && m.reports[0].wireMatched);
  assert.equal(m.budget.recommendedLimit, null);
  assert.equal(m.budget.requiredUnits, 257177);
  assert.equal(m.passes, false);
  assert.throws(() =>
    measure([{ ...swap, priorState }], { requireAuthorization: true }),
  );
  assert.throws(() =>
    measure([swap], { checks: [{ expectedWire: wire(before) }] }),
  );
  assert.throws(() => measure([before, after], { checks: [{}] }));
  assert.throws(() => compare([before], [after], { currentChecks: checks }));
});

test("reject repeated IDs, mismatched workloads, sparse arrays and ambiguous policy", () => {
  assert.throws(() => measure([before, before]), /Duplicate/);
  assert.throws(() => compare([before], [after, before]), /Duplicate/);
  assert.throws(() => measure([before, native]), /workloads/);
  assert.throws(() => compare([before], [swap]), /workloads/);
  for (const opts of [
    { requireAuthorization: 1 },
    { requireAuthorization: undefined },
    { maxUnit: 123 },
    { maxRegressionBps: 0 },
    {
      get checks() {
        assert.fail("getter");
      },
    },
  ])
    assert.throws(
      () => measure([before], opts),
      (e) => e.code !== "ERR_ASSERTION",
    );
  for (const input of [
    Array(2),
    [],
    Array(129).fill(native),
    null,
    {},
    [undefined],
  ])
    assert.throws(() => measure(input));
});

function mockEdgenet(values, genesis = edgenetGenesis, redactedTail = 2420) {
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://edgenet.solana.com");
    const { id, method, params } = JSON.parse(init.body);
    calls.push(method);
    let result = genesis;
    if (method !== "getGenesisHash") {
      assert.equal(method, "simulateTransaction");
      const copy = Buffer.from(params[0], "base64");
      assert.deepEqual(
        copy.subarray(-redactedTail),
        Buffer.alloc(redactedTail),
      );
      assert.equal(params[1].sigVerify, false);
      const units = values.shift();
      result = {
        context: { slot: 100 },
        value: {
          err: units === -1 ? "AccountNotFound" : null,
          unitsConsumed: Math.max(units, 0),
          replacementBlockhash: { blockhash: "new" },
        },
      };
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  return calls;
}

test("Edgenet plans are based on all requested attempts with signature redaction", async () => {
  const signed = wire(native);
  const calls = mockEdgenet([150, 150, -1, 0, 20001]);
  const a = await simulate(signed, { samples: 1, maxUnits: 165 });
  assert.equal(a.passes, true);
  assert.equal(a.budget.recommendedLimit, 165);
  assert.equal(a.finalityVerified, false);
  assert.deepEqual(calls, ["getGenesisHash", "simulateTransaction"]);
  const b = await simulate(signed, { samples: 2 });
  assert.equal(b.simulation.succeeded, 1);
  assert.equal(b.budget, null);
  assert.equal(b.passes, false);
  // Zero supplies no budget measurement. A successful report above
  // the signed limit contradicts the wire and invalidates the response.
  assert.equal((await simulate(signed, { samples: 1 })).budget, null);
  await assert.rejects(simulate(signed, { samples: 1 }), /signed compute limit/);
  assert.deepEqual(signed, wire(native));
});

test("simulation checks the signed v2 message ID before any Edgenet request", async () => {
  const [original, resigned, refreshed] = json(
    "./interop/solana-kit/fixtures/mixed.json",
  ).map(({ wireBase64 }) => Buffer.from(wireBase64, "base64"));
  const expectedTransactionId =
    "fcc5f0e28d42ac273daa8d4110fa3226a5a746702313a16b23e843ffbeee9f03";
  const options = Object.freeze({ samples: 1, expectedTransactionId });
  const broken = Buffer.from(original);
  broken[broken.length - 1] ^= 1;
  await assert.rejects(simulate(broken, options));
  await assert.rejects(simulate(refreshed, options), /expected transaction ID/);
  for (const bad of [
    { expectedTransactionId: undefined },
    { expectedTransactionId: null },
    { expectedTransactionId: expectedTransactionId.toUpperCase() },
    Object.create(options),
    Object.defineProperty({}, "expectedTransactionId", {
      value: expectedTransactionId,
    }),
    {
      get expectedTransactionId() {
        assert.fail("getter");
      },
    },
  ]) {
    await assert.rejects(
      simulate(original, bad),
      (e) => e.code !== "ERR_ASSERTION",
    );
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);

  // ML-DSA-44 signature, Ed25519 type byte (zero) and Ed25519 signature.
  const calls = mockEdgenet([150, 150, 150], edgenetGenesis, 2420 + 1 + 64);
  for (const input of [original, resigned]) {
    const report = await simulate(input, options);
    assert.equal(report.transactionId, expectedTransactionId);
    assert.ok(report.passes);
  }
  assert.notEqual(
    (await simulate(refreshed, { samples: 1 })).transactionId,
    expectedTransactionId,
  );
  assert.deepEqual(
    calls,
    Array(3).fill(["getGenesisHash", "simulateTransaction"]).flat(),
  );
});

test("invalid policy or wire fails before network I/O and wrong genesis stops simulation", async () => {
  const bad = wire(native);
  bad[bad.length - 1] ^= 1;
  for (const input of [bad, wire(before), new Uint8Array(8193)])
    await assert.rejects(simulate(input));
  await assert.rejects(simulate(wire(native), { maxUnits: 0 }));
  await assert.rejects(simulate(wire(native), { samples: 11 }));
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const calls = mockEdgenet([], "wrong");
  await assert.rejects(simulate(wire(native)), /genesis/);
  assert.deepEqual(calls, ["getGenesisHash"]);
});

test("strict simulation rejects impossible sample plans before fetch or progress", async () => {
  const input = wire(native);
  let progress = 0;
  for (const plan of [
    { samples: 1, minSamples: 2 },
    { minSamples: 4 }, // Edgenet defaults to three attempts.
    { samples: 10, minSamples: 11 },
    { samples: 10, minSamples: 400_000 },
  ]) {
    const options = Object.freeze({
      ...plan,
      requireFeasibleSamples: true,
      onProgress: () => progress++,
    });
    await assert.rejects(simulate(input, options), {
      name: "RangeError",
      message: /cannot meet minSamples/,
    });
  }
  assert.equal(progress, 0);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("simulation requires explicit boolean sample policy and valid counts", async () => {
  const input = wire(native);
  for (const value of [undefined, null, 0, 1, "false", "true"])
    await assert.rejects(simulate(input, { requireFeasibleSamples: value }));
  await assert.rejects(
    simulate(input, {
      get requireFeasibleSamples() {
        assert.fail("getter");
      },
    }),
    /explicit inputs/,
  );
  const strict = { requireFeasibleSamples: true };
  for (const samples of [0, 11, 1.5, "3", null])
    await assert.rejects(simulate(input, { ...strict, samples }));
  await assert.rejects(simulate(input, { ...strict, minSamples: 0 }));
  await assert.rejects(
    simulate(input, { ...strict, expectedTransactionId: "0".repeat(64) }),
    /expected transaction ID/,
  );
  assert.throws(() => measure([native], strict), /Unknown transaction option/);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("feasibility is opt-in and never increases the number of samples", async () => {
  const input = wire(native);
  const calls = mockEdgenet([150, 150, 150, -1]);
  const plan = { samples: 1, minSamples: 2 };
  for (const options of [plan, { ...plan, requireFeasibleSamples: false }]) {
    const failed = await simulate(input, options);
    assert.equal(failed.passes, false);
    assert.equal(failed.budget.count, 1);
    assert.equal(failed.budget.recommendedLimit, null);
  }
  const exact = { samples: 1, minSamples: 1, requireFeasibleSamples: true };
  assert.equal((await simulate(input, exact)).passes, true);
  const incomplete = await simulate(input, exact);
  assert.equal(incomplete.passes, false);
  assert.equal(incomplete.budget, null);
  assert.deepEqual(
    calls,
    Array(4).fill(["getGenesisHash", "simulateTransaction"]).flat(),
  );
});
