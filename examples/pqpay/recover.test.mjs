import assert from "node:assert/strict";
import { test } from "node:test";
import { generateMlDsa65Keypair, signDeliveryReceipt } from "@pq402xyz/sdk";
import saved from "./fixtures/payment.json" with { type: "json" };
import { publicPayment } from "./proof.mjs";
import { payAndRecover, recoverPayment } from "./recover.mjs";

const { resource, payer, transactionId: transaction } = publicPayment;
const api = "https://pq402.com/api/v1";
const challenge = JSON.parse(saved.terms.body);
const { receipt } = JSON.parse(saved.answer.body);
const [terms] = challenge.accepts;
const payment = {
  url: resource, terms, payer, transaction, api,
  receiptKey: Uint8Array.from(Buffer.from(receipt.publicKey, "base64")),
  payload: {
    x402Version: 2, resource: challenge.resource, accepted: terms,
    payload: { transaction: saved.transaction.wire },
  },
};

// Answer from the published recording. The recovery response is assembled
// around its original receipt. Unknown requests fail.
function mockFetch(t, { offer = terms, recovered = { recovered: true, reissued: false, receipt }, rpc = () => {} } = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const target = String(url);
    const body = options.body && JSON.parse(options.body);
    calls.push(body?.method ?? `${options.method ?? "GET"} ${target}`);
    if (target === "https://edgenet.solana.com") {
      const entry = saved.rpc.find((q) => q.request.method === body.method);
      assert.deepEqual(body.params, entry.request.params);
      const response = { ...JSON.parse(entry.body), id: body.id };
      rpc(response, calls);
      return Response.json(response);
    }
    if (target === `${api}/settle/recover`) return Response.json(recovered);
    if (target === `${api}/status`) return Response.json({
      receiptPublicKey: receipt.publicKey, facilitator: { address: terms.extra.feePayer },
    });
    if (target === `${api}/demo/faucet`) return Response.json({ ok: true });
    assert.equal(target, resource);
    if (options.method === "POST") throw Error("connection lost");
    return Response.json({ ...challenge, accepts: [offer] }, { status: 402 });
  });
  return calls;
}
const sent = (calls) => calls.filter((c) => c === `POST ${resource}`).length;

test("a recovered receipt must match the prepared payment and its balance changes", async (t) => {
  const calls = mockFetch(t);
  const report = await recoverPayment(payment);
  assert.deepEqual(calls, [`POST ${api}/settle/recover`, "getGenesisHash", "getTransaction", "getGenesisHash"]);
  assert.equal(report.transactionId, transaction);
  assert.equal(report.receiptRecovered, true);
  assert.equal(report.balanceReplayVerified, true);
  assert.equal(report.finalityVerified, false);
  assert.equal(report.authorizesCredit, false);
});

const signature = Buffer.from(receipt.signature, "base64");
signature[0] ^= 1;
// Valid under the key this payment names, but not under the trusted hosted key.
const other = generateMlDsa65Keypair();
const resigned = signDeliveryReceipt(receipt.fields, other);
for (const [name, options, change = {}] of [
  ["a missing receipt", { recovered: { recovered: false, errorReason: "receipt_not_found" } }],
  ["an altered receipt", { recovered: { recovered: true, receipt: { ...receipt, signature: signature.toString("base64") } } }],
  ["another signing key", { recovered: { recovered: true, receipt: resigned } }, { receiptKey: other.publicKey }],
  ["a receipt for another transaction", {}, { transaction: "0".repeat(64) }],
  ["a receipt for another buyer", {}, { payer: publicPayment.payTo }],
]) test("recovery stops before RPC on " + name, async (t) => {
  const calls = mockFetch(t, options);
  await assert.rejects(recoverPayment({ ...payment, ...change }));
  assert.deepEqual(calls, [`POST ${api}/settle/recover`]);
});

for (const [name, rpc] of [
  ["another cluster", (r, calls) => { if (calls.at(-1) === "getGenesisHash") r.result = "changed"; }],
  ["a missing transaction", (r, calls) => { if (calls.at(-1) === "getTransaction") r.result = null; }],
  ["different balance changes", (r, calls) => {
    if (calls.at(-1) !== "getTransaction") return;
    r.result.meta.postBalances[0]++;
    r.result.meta.postBalances[1]--;
  }],
]) test("a valid receipt is not enough with " + name, async (t) => {
  mockFetch(t, { rpc });
  await assert.rejects(recoverPayment(payment, 1));
});

test("a lost answer leads to one recovery request and never a second payment", async (t) => {
  const calls = mockFetch(t, { recovered: { recovered: false, errorReason: "settlement_unknown" } });
  await assert.rejects(payAndRecover(["--live"]));
  assert.equal(sent(calls), 1);
  assert.equal(calls.at(-1), `POST ${api}/settle/recover`);
});

test("nothing is sent without --live or for changed terms", async (t) => {
  const calls = mockFetch(t);
  for (const args of [[], ["--live", "other"], ["--rpc"]]) await assert.rejects(payAndRecover(args));
  assert.deepEqual(calls, []);
  for (const change of [{ amount: "1000001" }, { amount: "999999" }, { payTo: payer }]) {
    t.mock.restoreAll();
    const changed = mockFetch(t, { offer: { ...terms, ...change } });
    await assert.rejects(payAndRecover(["--live"]));
    assert.equal(changed[0], `GET ${resource}`);
    assert.equal(sent(changed), 0);
  }
});
