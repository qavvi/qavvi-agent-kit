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
    recovery: { id },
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
  assert.deepEqual(await post("receipt"), unavailable);
  store.status.mock.mockImplementation(async (id) => ({
    id,
    asset: "SOL",
    state: "pending",
    termsMatched: true,
  }));
  assert.deepEqual(await post("claim", { id, signature, review }), unavailable);
  assert.deepEqual(await post("reconcile", { id, signature, review }), unavailable);
  for (const method of ["create", "verifyAndClaim", "reconcile"])
    assert.equal(store[method].mock.callCount(), 1);
  store.verifyAndClaim.mock.mockImplementation(() => {
    throw Object.assign(Error(review.opening), { code: "QAVVI_NOT_FINALIZED" });
  });
  assert.deepEqual(await post("claim", { id, signature, review }), {
    code: 202,
    body: { error: "not_finalized" },
  });
  assert.equal(store.verifyAndClaim.mock.callCount(), 2);
  assert.equal(store.status.mock.callCount(), 4);
  orderFor.mock.mockImplementation(() => {
    throw Error(review.opening);
  });
  assert.equal((await post("status")).code, 503);
  sessionFor.mock.mockImplementation(() => {
    throw Error(review.opening);
  });
  assert.equal((await post("status")).code, 403);
});

test("only settlement checks return fixed second-provider outcomes and never retry", async (t) => {
  for (const [code, status, error] of [
    ["QAVVI_SETTLEMENT_UNAVAILABLE", 503, "settlement_unavailable"],
    ["QAVVI_SETTLEMENT_DISAGREEMENT", 409, "settlement_disagreement"],
  ]) {
    const { post, store } = setup(t);
    const fail = async () => {
      throw Object.assign(Error("private provider failure " + review.opening), { code });
    };
    store.status.mock.mockImplementation(async (key) => ({
      id: key, asset: "SOL", state: "pending", termsMatched: true,
    }));
    for (const [route, method] of [["claim", "verifyAndClaim"], ["reconcile", "reconcile"]]) {
      store[method].mock.mockImplementation(fail);
      assert.deepEqual(await post(route, { id, signature, review }), {
        code: status,
        body: { error },
      });
      assert.equal(store[method].mock.callCount(), 1);
    }
    store.status.mock.mockImplementation(fail);
    for (const route of ["status", "receipt", "claim", "reconcile"]) {
      const body = ["status", "receipt"].includes(route) ? { id } : { id, signature, review };
      assert.deepEqual(await post(route, body), { code: 409, body: { error: "check_status" } });
    }
    assert.equal(store.verifyAndClaim.mock.callCount(), 1);
    assert.equal(store.reconcile.mock.callCount(), 1);
    assert.equal(store.consume.mock.callCount(), 0);
  }
});

test("a changed session or order suppresses settlement diagnostics", async (t) => {
  const { post, store, order, sessionFor } = setup(t);
  store.status.mock.mockImplementation(async (key) => ({
    id: key, asset: "SOL", state: "pending", termsMatched: true,
  }));
  store.verifyAndClaim.mock.mockImplementation(async () => {
    order.lamports = "1";
    throw Object.assign(Error(review.opening), { code: "QAVVI_SETTLEMENT_DISAGREEMENT" });
  });
  assert.deepEqual(await post("claim", { id, signature, review }), {
    code: 409,
    body: { error: "check_status" },
  });
  store.reconcile.mock.mockImplementation(async () => {
    sessionFor.mock.mockImplementation(() => null);
    throw Object.assign(Error(review.opening), { code: "QAVVI_SETTLEMENT_UNAVAILABLE" });
  });
  assert.deepEqual(await post("reconcile", { id, signature, review }), {
    code: 403,
    body: { error: "forbidden" },
  });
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
  store.status.mock.mockImplementation(async (key) => ({
    id: key,
    termsMatched: true,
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
  store.reconcile.mock.mockImplementation(async ({ id }) => ({
    order: { ...row, id, state: "reconcile" },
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

const paid = (id) => ({
  id,
  asset: "SOL",
  termsMatched: true,
  state: "paid",
  signature,
  fee: 5000,
  slot: 42,
  creditedAt: Date.now(),
});

test("old status APIs cannot authorize a receipt, signing or verification", async (t) => {
  const { post, store } = setup(t);
  store.status.mock.mockImplementation(async (key) => {
    const row = paid(key);
    delete row.termsMatched;
    return row;
  });
  for (const [route, body] of Object.entries({
    status: { id },
    receipt: { id },
    consume: { id, challenge: random(), expiresAt: Date.now() + 10000 },
    claim: { id, signature, review },
    reconcile: { id, signature, review },
  }))
    assert.deepEqual(await post(route, body), { code: 409, body: { error: "check_status" } });
  for (const method of ["consume", "verifyAndClaim", "reconcile"])
    assert.equal(store[method].mock.callCount(), 0);
});

test("async lookups cannot release a receipt for an expired session or changed order", async (t) => {
  for (const [change, code] of [
    [
      ({ session }) => {
        session.expiresAt = Date.now();
      },
      403,
    ],
    [
      ({ sessionFor, session }) =>
        sessionFor.mock.mockImplementation(() => ({ ...session, subject: "customer_b" })),
      403,
    ],
    [
      ({ orderFor, order }) =>
        orderFor.mock.mockImplementation(() => ({ ...order, subject: "customer_b" })),
      404,
    ],
    [
      ({ order }) => {
        order.lamports = "999";
      },
      409,
    ],
  ]) {
    const app = setup(t);
    app.store.status.mock.mockImplementation(async (key) => {
      change(app);
      return paid(key);
    });
    const result = await app.post("receipt");
    assert.equal(result.code, code);
    assert.deepEqual(Object.keys(result.body), ["error"]);
  }
});

test("competing claims cannot substitute another signature in the displayed receipt", async (t) => {
  const { post, store } = setup(t);
  const other = bs58.encode(randomBytes(64));
  let credited = false;
  store.status.mock.mockImplementation(async (key) =>
    credited
      ? { ...paid(key), signature: other }
      : { id: key, asset: "SOL", termsMatched: true, state: "pending" },
  );
  store.verifyAndClaim.mock.mockImplementation(async () => {
    credited = true;
  });
  assert.deepEqual(await post("claim", { id, signature, review }), {
    code: 409,
    body: { error: "check_status" },
  });
  assert.equal(store.verifyAndClaim.mock.callCount(), 1);
});

test("a delayed reservation cannot release an expired signing approval or retry", async (t) => {
  const { post, store } = setup(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  store.status.mock.mockImplementation(async (key) => ({
    id: key,
    asset: "SOL",
    state: "open",
    signBy: now + 5000,
    termsMatched: true,
  }));
  store.consume.mock.mockImplementation(async () => {
    now += 1000;
    return true;
  });
  assert.deepEqual(await post("consume", { id, challenge: random(), expiresAt: now + 1000 }), {
    code: 409,
    body: { error: "signing_stopped" },
  });
  assert.equal(store.consume.mock.callCount(), 1);
});

test("the real SQLite store isolates users and terms through an async adapter", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-merchant-"));
  const store = openPaymentOrderStore({ path: join(dir, "ledger.db"), create: true });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const { post, session, order } = setup(t, {
    store: {
      ...store,
      status: async (...args) => store.status(...args),
      consume: async (input) => store.consume(input),
    },
  });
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
  const lamports = order.lamports;
  order.lamports = "999";
  const consume = { id, challenge: sol.payment.challenge, expiresAt: Date.now() + 10000 };
  assert.equal((await post("status")).code, 409);
  assert.equal((await post("consume", consume)).code, 409);
  order.lamports = lamports;
  assert.equal((await post("status")).body.state, "open");
  assert.equal((await post("recovery")).code, 409);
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
  const reserve = () => post("consume", { id, challenge: usdc.payment.challenge, expiresAt });
  const concurrent = await Promise.all([reserve(), reserve()]);
  assert.deepEqual(concurrent.map((response) => response.code).sort(), [200, 409]);
  const pending = (await post("status")).body;
  assert.equal(pending.state, "pending");
  assert(!Object.hasOwn(pending, "recoveryDigest"));
  const recovery = await post("recovery");
  assert.equal(recovery.code, 200);
  const { recoveryDigest, ...status } = recovery.body;
  assert.match(recoveryDigest, /^[a-f0-9]{64}$/);
  assert.notEqual(recoveryDigest, usdc.payment.challenge);
  assert.deepEqual(status, pending);
  assert.equal((await post("recovery", { id, signature, review })).code, 400);
  assert.equal((await post("receipt")).code, 409);
  assert.equal((await post("claim", { id, signature, review })).code, 409);
  session.subject = order.subject = "customer_a";
  assert.equal((await post("recovery")).code, 409);
  assert.equal((await post("status")).code, 409);
  order.asset = "SOL";
  assert.equal((await post("status")).body.state, "open");
  assert.deepEqual(reads, [
    "getGenesisHash",
    "getLatestBlockhash",
    "getGenesisHash",
    "getLatestBlockhash",
  ]);
});
