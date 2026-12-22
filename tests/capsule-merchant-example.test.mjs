import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { openPaymentOrderStore } from "qavvi-agent-kit/solana/order-store";
import { createMerchantHandler } from "../examples/solana/merchant/handler.mjs";
import "../examples/solana/merchant/offline.mjs";

const origin = "https://shop.example",
  id = "item_42";
const random = () => randomBytes(32).toString("hex");
const address = () => bs58.encode(ed25519.getPublicKey(randomBytes(32)));
const signature = bs58.encode(randomBytes(64));
const review = {
  version: "qavvi-private-solana-review-v1",
  opening: random(),
  challenge: random(),
  message: Buffer.alloc(152).toString("base64"),
  policy: {},
  capsule: {},
};

function setup(t, merchant = {}) {
  const session = { subject: "customer_a", csrf: random(), expiresAt: Date.now() + 60000 };
  const order = {
    id,
    subject: session.subject,
    asset: "SOL",
    sender: address(),
    recipient: address(),
    lamports: "1000000",
    maxFeeLamports: "5000",
  };
  const sessionFor = t.mock.fn((cookie) => (cookie === "session=test" ? session : null));
  const orderFor = t.mock.fn(() => order);
  const store = Object.fromEntries(
    ["create", "status", "consume", "verifyAndClaim", "reconcile"].map((name) => [
      name,
      t.mock.fn(() => {
        throw Error("private provider failure " + review.opening);
      }),
    ]),
  );
  const options = { origin, sessionFor, orderFor, store, ...merchant };
  const handle = createMerchantHandler(options);
  const defaults = {
    origin,
    cookie: "session=test",
    "content-type": "application/json",
    "x-csrf-token": session.csrf,
  };
  async function post(
    route,
    body = { id },
    { url = origin + "/payments/" + route, method = "POST", headers = {} } = {},
  ) {
    const h = new Headers(defaults);
    for (const [key, value] of Object.entries(headers))
      value === null ? h.delete(key) : h.set(key, value);
    const response = await handle(
      new Request(url, {
        method,
        headers: h,
        duplex: "half",
        body:
          method === "GET"
            ? undefined
            : typeof body === "string" ||
                body instanceof Uint8Array ||
                body instanceof ReadableStream
              ? body
              : JSON.stringify(body),
      }),
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(response.headers.get("access-control-allow-origin"), null);
    const text = await response.text();
    for (const secret of [review.opening, session.csrf, "private provider failure"])
      assert(!text.includes(secret));
    return { code: response.status, body: JSON.parse(text) };
  }
  const untouched = () =>
    Object.values(store).forEach((m) => assert.equal(m.mock.callCount(), 0));
  return { session, order, sessionFor, orderFor, store, options, post, untouched };
}

test("exact HTTPS origin, path and explicit session/order dependencies", async (t) => {
  const { post, options, sessionFor, untouched } = setup(t);
  for (const patch of [
    { origin: "http://shop.example" },
    { origin: origin + "/x" },
    { origin: "*" },
    { sessionFor: null },
    { orderFor: undefined },
    { store: {} },
  ])
    assert.throws(() => createMerchantHandler({ ...options, ...patch }));
  for (const headers of [
    { origin: null },
    { origin: "null" },
    { origin: "https://evil.example" },
    { origin: origin + ".evil.example" },
    { host: "other.example" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
    { cookie: null },
  ])
    assert.equal((await post("create", { id }, { headers })).code, 403);
  for (const url of [
    origin + "/payments/create?user=other",
    origin + "/payments/unknown",
    "https://evil.example/payments/create",
  ])
    assert.equal((await post("create", { id }, { url })).code, 404);
  assert.equal((await post("create", { id }, { method: "GET" })).code, 405);
  for (const headers of [
    { "content-type": null },
    { "content-type": "text/plain" },
    { "content-encoding": "gzip" },
  ])
    assert.equal((await post("create", { id }, { headers })).code, 415);
  assert.equal(sessionFor.mock.callCount(), 0);
  untouched();
});

test("no missing, expired, forged or wrong-session access even for status and receipts", async (t) => {
  const { post, session, orderFor, untouched } = setup(t);
  for (const route of ["create", "consume", "status", "claim", "receipt", "reconcile"]) {
    for (const headers of [
      { cookie: "session=other" },
      { "x-csrf-token": null },
      { "x-csrf-token": random() },
    ])
      assert.equal((await post(route, { id }, { headers })).code, 403);
  }
  session.expiresAt = Date.now();
  assert.equal((await post("status")).code, 403);
  assert.equal(orderFor.mock.callCount(), 0);
  untouched();
});

test("cross-customer, mismatched ID and expired session during application lookup", async (t) => {
  const { post, order, orderFor, session, untouched } = setup(t);
  order.subject = "customer_b";
  const inputs = {
    create: { id },
    status: { id },
    receipt: { id },
    consume: { id, challenge: random(), expiresAt: Date.now() + 1000 },
    claim: { id, signature, review },
    reconcile: { id, signature, review },
  };
  for (const [route, data] of Object.entries(inputs))
    assert.deepEqual(await post(route, data), { code: 404, body: { error: "not_found" } });
  order.subject = session.subject;
  assert.equal((await post("status", { id: "another_order" })).code, 404);
  orderFor.mock.mockImplementation(() => {
    session.expiresAt = Date.now() - 1;
    return order;
  });
  assert.equal((await post("receipt")).code, 403);
  untouched();
});

test("reject client price, payer, merchant, fee, identity, status and proof overrides", async (t) => {
  const { post, orderFor, untouched } = setup(t);
  for (const field of [
    "asset",
    "amount",
    "lamports",
    "sender",
    "recipient",
    "maxFeeLamports",
    "subject",
    "slotWindow",
    "message",
    "signature",
    "csrf",
    "workerPin",
  ])
    assert.equal((await post("create", { id, [field]: "override" })).code, 400);
  assert.equal((await post("claim", { id, signature, review, claim: true })).code, 400);
  assert.equal((await post("status", { id, state: "paid" })).code, 400);
  assert.equal((await post("consume", { id, challenge: random(), expiresAt: null })).code, 400);
  for (const bad of [
    undefined,
    null,
    [],
    { ...review, opening: "bad" },
    { ...review, challenge: 0 },
    { ...review, extra: "field" },
  ])
    assert.equal((await post("reconcile", { id, signature, review: bad })).code, 400);
  assert.equal((await post("claim", { id, review, signature: "abc" })).code, 400);
  assert.equal(orderFor.mock.callCount(), 0);
  untouched();
});

test("bound actual streams and reject malformed JSON, encoding and declared length", async (t) => {
  const { post, orderFor, untouched } = setup(t);
  for (const body of [
    "",
    "[1]",
    "{",
    "null",
    "false",
    "{}",
    "1",
    { id: ".." },
    { id: "a".repeat(129) },
    '{"id":"item_42","__proto__":{}}',
    Buffer.from([0xc0, 0xaf]),
    " ".repeat(1025) + JSON.stringify({ id }),
  ])
    assert.equal((await post("status", body)).code, 400);
  for (const length of ["0", "3", "2048", "-1", "1e3", "123,123"])
    assert.equal(
      (await post("create", { id }, { headers: { "content-length": length } })).code,
      400,
    );
  const stream = new ReadableStream({
    start(c) {
      c.enqueue(Buffer.alloc(65536, 32));
      c.enqueue(Buffer.alloc(65536, 32));
      c.enqueue(Buffer.from(JSON.stringify({ id, review, signature })));
      c.close();
    },
  });
  assert.equal((await post("claim", stream)).code, 400);
  assert.equal(orderFor.mock.callCount(), 0);
  untouched();
});

test("fixed failure bodies, no automatic retry, no raw provider errors or disclosures", async (t) => {
  const { post, store, sessionFor, orderFor } = setup(t);
  const unavailable = { code: 409, body: { error: "check_status" } };
  assert.deepEqual(await post("create"), unavailable);
  assert.deepEqual(await post("claim", { id, signature, review }), unavailable);
  assert.deepEqual(await post("reconcile", { id, signature, review }), unavailable);
  assert.deepEqual(await post("receipt"), unavailable);
  for (const method of ["create", "verifyAndClaim", "reconcile", "status"])
    assert.equal(store[method].mock.callCount(), 1);
  store.verifyAndClaim.mock.mockImplementation(() => {
    throw Object.assign(Error(review.opening), { code: "QAVVI_NOT_FINALIZED" });
  });
  assert.deepEqual(await post("claim", { id, signature, review }), {
    code: 202,
    body: { error: "not_finalized" },
  });
  assert.equal(store.verifyAndClaim.mock.callCount(), 2);
  assert.equal(store.status.mock.callCount(), 1);
  orderFor.mock.mockImplementation(() => {
    throw Error(review.opening);
  });
  assert.equal((await post("status")).code, 503);
  sessionFor.mock.mockImplementation(() => {
    throw Error(review.opening);
  });
  assert.equal((await post("status")).code, 403);
});

test("receipts project only paid public fields, reconciliation never invokes claim", async (t) => {
  const { post, store } = setup(t);
  const row = {
    state: "paid",
    signature,
    asset: "SOL",
    fee: 5000,
    slot: 42,
    creditedAt: 123456789,
  };
  store.status.mock.mockImplementation(() => ({
    ...row,
    review,
    privateValue: review.opening,
  }));
  const expected = {
    id,
    ...row,
    transactionUrl: "https://explorer.solana.com/tx/" + signature,
  };
  assert.deepEqual((await post("receipt")).body, expected);
  store.reconcile.mock.mockImplementation(() => ({
    order: { ...row, state: "reconcile" },
    settlement: { ...row, review },
    authorizesCredit: false,
  }));
  assert.deepEqual((await post("reconcile", { id, signature, review })).body, {
    id,
    state: "reconcile",
    asset: "SOL",
    fee: 5000,
    slot: 42,
    matched: true,
    authorizesCredit: false,
  });
  assert.equal(store.verifyAndClaim.mock.callCount(), 0);
  assert.equal(store.consume.mock.callCount(), 0);
});

test("the real SQLite store isolates two customers using the same order number", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-merchant-"));
  const store = openPaymentOrderStore({ path: join(dir, "ledger.db"), create: true });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { post, session, order } = setup(t, { store });
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    const { id, method, jsonrpc } = JSON.parse(init.body);
    reads.push(method);
    assert(["getGenesisHash", "getLatestBlockhash"].includes(method));
    return Response.json({
      id,
      jsonrpc,
      result:
        method === "getGenesisHash"
          ? "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
          : { context: { slot: 900000 }, value: { blockhash: bs58.encode(randomBytes(32)) } },
    });
  });
  const sol = (await post("create")).body;
  assert.equal(sol.payment.sender, order.sender);
  assert.equal(sol.payment.recipient, order.recipient);
  assert.equal(sol.payment.lamports, order.lamports);
  assert.equal(Buffer.from(sol.payment.message, "base64").length, 152);
  assert.equal((await post("claim", { id, signature, review })).code, 409);
  session.subject = order.subject = "customer_b";
  order.asset = "USDC";
  order.amount = "123";
  assert.equal((await post("status")).code, 404);
  const usdc = (await post("create")).body;
  assert.equal(usdc.payment.amount, "123");
  assert.equal(Buffer.from(usdc.payment.message, "base64").length, 216);
  assert.notEqual(sol.payment.challenge, usdc.payment.challenge);
  const expiresAt = Date.now() + 5000;
  assert.equal(
    (await post("consume", { id, challenge: sol.payment.challenge, expiresAt })).code,
    409,
  );
  assert.equal(
    (await post("consume", { id, challenge: usdc.payment.challenge, expiresAt })).code,
    200,
  );
  assert.equal(
    (await post("consume", { id, challenge: usdc.payment.challenge, expiresAt })).code,
    409,
  );
  assert.equal((await post("status")).body.state, "pending");
  assert.equal((await post("receipt")).code, 409);
  assert.equal((await post("claim", { id, signature, review })).code, 409);
  session.subject = order.subject = "customer_a";
  assert.equal((await post("status")).body.state, "open");
  assert.deepEqual(reads, [
    "getGenesisHash",
    "getLatestBlockhash",
    "getGenesisHash",
    "getLatestBlockhash",
  ]);
});
