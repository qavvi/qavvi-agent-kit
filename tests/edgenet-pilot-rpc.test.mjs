import assert from "node:assert/strict";
import { test } from "node:test";
import transfer from "../examples/solana/edgenet-ml-dsa-transfer.json" with { type: "json" };
import swap from "../examples/solana/edgenet-ml-dsa-swap.json" with { type: "json" };
import { submitOnce } from "../examples/solana/edgenet-pilot-rpc.mjs";

// The wires are archived Edgenet transactions. All responses, including
// submission and finalization, come from this local stub.
function fixture(t, record, transactionId) {
  const wire = record.transaction[0];
  const results = {
    getGenesisHash: transfer.genesisHash,
    simulateTransaction: {
      context: { slot: record.slot },
      value: { err: null, unitsConsumed: 150 },
    },
    sendTransaction: transactionId,
    getTransaction: structuredClone(record),
  };
  const calls = [];
  const edits = {};
  t.mock.method(console, "log", () => {});
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    assert.equal(url, "https://edgenet.solana.com");
    const { method, params, id } = JSON.parse(body);
    calls.push(method);
    assert.ok(Object.hasOwn(results, method));
    if (method === "simulateTransaction") {
      assert.equal(params[0], wire);
      assert.equal(params[1].sigVerify, true);
    }
    if (method === "sendTransaction") {
      assert.equal(params[0], wire);
      assert.equal(params[1].maxRetries, 0);
      assert.equal(params[1].skipPreflight, false);
    }
    const json = JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: results[method],
    });
    return new Response(edits[method]?.(json) ?? json);
  });
  return {
    sim: results.simulateTransaction.value,
    meta: results.getTransaction.meta,
    calls,
    edits,
    run() {
      calls.length = 0;
      return submitOnce(
        wire,
        transactionId,
        Date.now() + 30_000,
        record.slot,
        record.meta.fee,
      );
    },
  };
}

const preflight = ["getGenesisHash", "simulateTransaction"];
const observed = [...preflight, "sendTransaction", "getTransaction"];
for (const [name, archive, limit] of [
  ["transfer", transfer, 20_000],
  ["swap", swap, 200_000],
]) {
  test(`Edgenet ${name} checks the signed limit before sending and after observation`, async (t) => {
    const { sim, meta, calls, run } = fixture(
      t,
      archive.record,
      archive.transactionId,
    );
    sim.unitsConsumed = limit + 1;
    await assert.rejects(run(), /compute/i);
    assert.deepEqual(calls, preflight);

    sim.unitsConsumed = limit;
    meta.computeUnitsConsumed = limit + 1;
    await assert.rejects(run(), /compute/i);
    assert.deepEqual(calls, observed);

    for (const count of [limit, 0, null, undefined]) {
      meta.computeUnitsConsumed = count;
      const result = await run();
      assert.equal(result.meta.computeUnitsConsumed, count);
      assert.deepEqual(calls, observed);
    }
  });
}

test("ambiguous RPC counts cannot become valid compute measurements during parsing", async (t) => {
  const { run, edits, calls } = fixture(
    t,
    transfer.record,
    transfer.transactionId,
  );
  for (const [method, key] of [
    ["simulateTransaction", "unitsConsumed"],
    ["getTransaction", "computeUnitsConsumed"],
  ]) {
    const field = JSON.stringify(key) + ":150";
    for (const replacement of [
      field + ".000000000000001",
      field + "001," + field,
    ]) {
      edits[method] = (json) => json.replace(field, replacement);
      await assert.rejects(run(), /RPC response/);
      assert.deepEqual(
        calls,
        method === "simulateTransaction" ? preflight : observed,
      );
    }
    delete edits[method];
  }
});

for (const [name, record, id] of [
  ["migration", transfer.migration, transfer.migrationId],
  ["swap setup", swap.setup, swap.setupId],
]) {
  test(`legacy ${name} does not inherit a native compute limit`, async (t) => {
    const { run, sim, meta, calls } = fixture(t, record, id);
    sim.unitsConsumed = meta.computeUnitsConsumed = 200_001;
    assert.equal((await run()).version, "legacy");
    assert.deepEqual(calls, observed);
  });
}
