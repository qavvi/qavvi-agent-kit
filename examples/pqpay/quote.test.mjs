import assert from "node:assert/strict";
import { test } from "node:test";
import { BRIDGE_NOTICE, orderDigest } from "@pq402xyz/sdk";
import proof from "./fixtures/payment.json" with { type: "json" };
import { inspectQuote, requestQuote } from "./quote.mjs";

const url = "https://pq402.com/api/v1/paid/mainnet/solana-snapshot";
const payTo = "Axvu68YJDVczhJox5t5SMZtjGLWN8APeciWukud5wbb4";
const network = "solana-mainnet-bridge";

// Synthetic quote with the public receipt key from PQ402's archived example.
function quote() {
  const order = {
    v: 1, checkoutId: "paid-solana-snapshot", mode: "product",
    merchantName: "PQ402", title: "Solana snapshot", invoiceNumber: null,
    lineItems: [{ description: "Solana snapshot", quantity: 1, unitAmount: "100000" }],
    subtotal: "100000", discount: "0", total: "100000", network, asset: "SOL",
    payTo, splits: null, customerCommitment: null, creditSessionId: null,
  };
  return {
    x402Version: 2,
    error: "PAYMENT-SIGNATURE header is required",
    resource: { url, description: order.title, mimeType: "application/json" },
    accepts: [{
      scheme: "exact", network, amount: order.total, asset: "SOL", payTo,
      maxTimeoutSeconds: 300,
      extra: {
        notice: BRIDGE_NOTICE,
        authorizationScheme: "ml-dsa-65", transferScheme: "ed25519", commitment: "finalized",
        submit: "server", receiptPublicKey: JSON.parse(proof.answer.body).receipt.publicKey,
        recentBlockhash: "FDLBkzqhBn4FSeeiLgUuwcn99cij7C3oymwbnn27vfYs",
        lastValidBlockHeight: 465101751, checkoutId: order.checkoutId,
        order, orderDigest: orderDigest(order),
      },
    }],
  };
}

function response(text = JSON.stringify(quote()), headers = {}, status = 402) {
  return new Response(text, {
    status, headers: {
      "content-type": "application/json",
      "payment-required": Buffer.from(text).toString("base64"), ...headers,
    },
  });
}

test("only --live makes one fixed, unsigned request and returns a quote, not a payment", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (target, init) => {
    assert.equal(target, url);
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.body, undefined);
    assert.deepEqual([...new Headers(init.headers)], []);
    assert.ok(init.signal instanceof AbortSignal);
    return response();
  });
  for (const args of [[], ["--live", url], ["--test"]]) await assert.rejects(requestQuote(args));
  assert.equal(fetch.mock.callCount(), 0);
  const result = await requestQuote(["--live"]);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.resource, url);
  assert.equal(result.payTo, payTo);
  assert.equal(result.amountLamports, "100000");
  assert.equal(result.receiptKeyMatched, true);
  assert.equal(result.orderDigest, quote().accepts[0].extra.orderDigest);
  assert.equal(result.authenticated, false);
  assert.equal(result.paymentSent, false);
  assert.equal(result.settlementVerified, false);
  assert.equal(JSON.stringify(result).includes("recentBlockhash"), false);
});

test("reject changed terms, substituted receipt keys, splits and resealed orders", async () => {
  for (const alter of [
    q => q.x402Version = 1,
    q => q.resource.url += "?other=1",
    q => q.accepts.push(q.accepts[0]),
    (_, a) => a.scheme = "exact-split",
    (_, a) => a.network = "solana-edgenet-pq",
    (_, a) => a.amount = "100001",
    (_, a) => a.amount = "99999",
    (_, a) => a.asset = "USDC",
    (_, a) => a.payTo = "11111111111111111111111111111111",
    (_, a) => a.maxTimeoutSeconds++,
    (_, a) => a.splits = [],
    (_, a, e) => e.authorizationScheme = "ed25519",
    (_, a, e) => e.transferScheme = "ml-dsa-65",
    (_, a, e) => e.commitment = "processed",
    (_, a, e) => e.submit = "client",
    (_, a, e) => e.receiptPublicKey = Buffer.alloc(1952, 1).toString("base64"),
    (_, a, e) => e.receiptPublicKey += "=",
    (_, a, e) => e.recentBlockhash = "bad",
    (_, a, e) => e.lastValidBlockHeight = -1,
    (_, a, e) => e.checkoutId = "other",
    (_, a, e) => e.order.total = "1",
    (_, a, e) => {
      e.order.title = "other";
      e.orderDigest = orderDigest(e.order);
    },
  ]) {
    const q = quote();
    alter(q, q.accepts[0], q.accepts[0].extra);
    await assert.rejects(inspectQuote(response(JSON.stringify(q))), /PQPay quote/);
  }
});

test("reject ambiguous inputs and stop an oversized response without a retry", async (t) => {
  const text = JSON.stringify(quote());
  for (const bad of [
    response(text, {}, 200),
    response(text, { "content-type": "text/html" }),
    response(text, { "payment-required": "" }),
    response(text, { "payment-required": Buffer.from(text + " ").toString("base64") }),
    response(text.replace('"amount":', '"amount":"1","amount":')),
    response(text.replace('"x402Version":2', '"x402Version":2.00000000000000001')),
    response("private-response-body"),
  ]) await assert.rejects(inspectQuote(bad), { message: "Invalid PQPay quote." });
  let cancelled = false;
  const stream = new ReadableStream({
    pull(c) { c.enqueue(new Uint8Array(8193)); },
    cancel() { cancelled = true; },
  });
  const fetch = t.mock.method(globalThis, "fetch", async () =>
    new Response(stream, { status: 402, headers: response().headers }));
  await assert.rejects(requestQuote(["--live"]));
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(cancelled);
});
