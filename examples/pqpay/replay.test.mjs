import assert from "node:assert/strict";
import { test } from "node:test";
import saved from "./fixtures/payment.json" with { type: "json" };
import { replayPublicPayment, publicPayment } from "./proof.mjs";

function mockRpc(t, change = () => {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { id, method, params } = JSON.parse(options.body);
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    const entry = saved.rpc.find((q) => q.request.method === method);
    assert.deepEqual(params, entry.request.params);
    calls.push(method);
    const response = { ...JSON.parse(entry.body), id };
    change(response, calls.length);
    return Response.json(response);
  });
  return calls;
}

test("the default public proof replay is offline and rejects unrecognized arguments", async (t) => {
  const calls = mockRpc(t);
  assert.equal((await replayPublicPayment([])).liveRpcMatched, false);
  for (const args of [["--live", "other"], ["--rpc"], ["--live", "--live"]])
    await assert.rejects(replayPublicPayment(args));
  assert.deepEqual(calls, []);
});

test("an explicit public lookup compares the full transaction between cluster checks", async (t) => {
  const calls = mockRpc(t);
  const result = await replayPublicPayment(["--live"]);
  assert.deepEqual(calls, ["getGenesisHash", "getTransaction", "getGenesisHash"]);
  assert.equal(result.transactionId, publicPayment.transactionId);
  assert.equal(result.liveRpcMatched, true);
  assert.equal(result.finalityVerified, false);
  assert.equal(result.authorizesCredit, false);
});

for (const [name, at, change] of [
  ["another cluster", 1, (r) => { r.result = "changed"; }],
  ["pruned history", 2, (r) => { r.result = null; }],
  ["a different wire", 2, (r) => { r.result.transaction[0] += "A"; }],
  ["consistent deltas with different balances", 2, (r) => {
    r.result.meta.preBalances[0]++;
    r.result.meta.postBalances[0]++;
  }],
  ["a reset during lookup", 3, (r) => { r.result = "changed"; }],
]) test("public lookup stops on " + name, async (t) => {
  const calls = mockRpc(t, (r, n) => { if (n === at) change(r); });
  await assert.rejects(replayPublicPayment(["--live"]));
  assert.equal(calls.length, at);
});
