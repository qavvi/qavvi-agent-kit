// The store, local PostgreSQL connections and secondary transport are real.
// Hardware and both RPC datasets are synthetic. Never open a network socket.
import assert from "node:assert/strict";
import { createMerchantReader } from "../../examples/solana/merchant/reader.mjs";
import { fixture, selectFixture } from "../order-contention/fixtures.mjs";

const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const fullRead = ["primary", "getGenesisHash", "getTransaction"];

export async function witnessChecks({ asset, admin, pools, open, simulate, expectState }) {
  const sol = asset === "SOL";
  const calls = [];
  let mode = "setup";
  let credited = false;
  const settlementWitness = createMerchantReader({
    endpoint: "https://witness.example/mainnet",
    async fetcher(url, init) {
      const request = JSON.parse(init.body);
      const { jsonrpc, method, params } = request;
      assert.equal(url, "https://witness.example/mainnet");
      assert.equal(method, params.length === 0 ? "getGenesisHash" : "getTransaction");
      if (method === "getTransaction") assert.equal(params[0], input.signature);

      // Observe while the adapter awaits this RPC, not after it returns.
      // Record the event only after every check succeeds. The transport
      // masks callback exceptions, so the outer trace must match exactly.
      assert(pools.every((pool) => pool.totalCount === pool.idleCount));
      const { rows } = await admin.query(
        `SELECT count(*)::int AS connected, count(xact_start)::int AS active,
          EXISTS (SELECT 1 FROM qavvi_orders.credits WHERE id=$1) AS credited
        FROM pg_catalog.pg_stat_activity
        WHERE datname=current_database() AND usename='fixture_app'`,
        [id],
      );
      assert(rows[0].connected > 0);
      assert.equal(rows[0].active, 0);
      assert.equal(rows[0].credited, credited);
      calls.push(method);

      let result = genesis;
      if (method === "getGenesisHash") {
        if (mode === "wrong_network") result = "other";
      } else {
        if (mode === "unavailable") throw Error("Offline fixture outage");
        result = structuredClone(record);
        // The next slot is within policy. A second valid but different slot
        // still cannot corroborate the primary observation.
        if (mode === "slot_mismatch") result.slot++;
        if (mode === "balance_mismatch") {
          if (sol) result.meta.postBalances[1]--;
          else result.meta.postTokenBalances[1].uiTokenAmount.amount = "999999";
        }
      }
      return Response.json({ id: request.id, jsonrpc, result });
    },
  });
  const store = open({ pool: pools[0], settlementWitness });
  simulate();
  const {
    id,
    approval,
    proof: { input, pin, record },
  } = await fixture(store, sol ? 30 : 31, true);
  selectFixture(pin);
  assert.equal(await store.consume(approval), true);
  const pending = await expectState(id, "pending");
  assert(pending.lastSlot >= record.slot + 1);
  assert.deepEqual(calls, []);
  simulate((signature) => {
    assert.equal(signature, input.signature);
    calls.push("primary");
    return mode === "primary_missing" ? null : record;
  });

  for (const check of [store.reconcile, store.verifyAndClaim]) {
    // Neither reader gets a payment identifier for an invalid private review.
    await assert.rejects(check({ ...input, review: { ...input.review, opening: "" } }));
    assert.deepEqual(calls, []);
    assert.deepEqual(await expectState(id, "pending"), pending);
    for (const [scenario, trace] of [
      ["primary_missing", ["primary"]],
      ["wrong_network", ["primary", "getGenesisHash"]],
      ["unavailable", fullRead],
      ["slot_mismatch", fullRead],
      ["balance_mismatch", fullRead],
    ]) {
      mode = scenario;
      await assert.rejects(check(input));
      assert.deepEqual(calls.splice(0), trace);
      assert.deepEqual(await expectState(id, "pending"), pending);
    }
  }

  mode = "match";
  const audit = await store.reconcile(input);
  assert.deepEqual(calls.splice(0), fullRead);
  assert.equal(audit.authorizesCredit, false);
  assert.deepEqual(audit.order, pending);
  assert.deepEqual(await expectState(id, "pending"), pending);
  const payment = await store.verifyAndClaim(input);
  assert.deepEqual(calls.splice(0), fullRead);
  assert.deepEqual(payment, audit.settlement);
  assert.equal(payment.signature, input.signature);
  assert.equal(payment.hardwareVerified, true);
  credited = true;
  const paid = await expectState(id, "paid");
  assert.equal(paid.signature, input.signature);
  assert.equal(paid.slot, record.slot);
  assert.equal(paid.fee, record.meta.fee);

  // A historical credit cannot excuse a failed fresh reconciliation.
  mode = "unavailable";
  await assert.rejects(store.reconcile(input));
  assert.deepEqual(calls.splice(0), fullRead);
  assert.deepEqual(await expectState(id, "paid"), paid);
  await assert.rejects(store.verifyAndClaim(input));
  assert.deepEqual(calls, []);
}
