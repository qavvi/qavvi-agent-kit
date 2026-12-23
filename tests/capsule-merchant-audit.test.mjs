import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { openPaymentOrderStore } from "qavvi-agent-kit/solana/order-store";
import { openPostgresPaymentOrderStore } from "qavvi-agent-kit/solana/postgres-store";
import { auditMerchantOrders } from "../examples/solana/merchant/audit.mjs";
import { createMerchantHandler } from "../examples/solana/merchant/handler.mjs";

// Synthetic ledger rows only. No signatures, hardware or RPC are requested.
beforeEach((t) => {
  const fail = () => {
    throw Error("Network disabled");
  };
  const http = t.mock.method(globalThis, "fetch", fail);
  const socket = t.mock.method(Socket.prototype, "connect", fail);
  t.after(() => assert.equal(http.mock.callCount() + socket.mock.callCount(), 0));
});

const sender = bs58.encode(ed25519.Point.BASE.toBytes());
const recipient = bs58.encode(ed25519.Point.BASE.double().toBytes());
const sol = {
  id: "invoice_private",
  subject: "first-customer",
  asset: "SOL",
  sender,
  recipient,
  lamports: "18446744073709551615",
  maxFeeLamports: "40001",
  slotWindow: { firstSlot: 300, lastSlot: 320 },
};
const usdc = {
  id: sol.id,
  subject: "second-customer",
  asset: "USDC",
  sender,
  recipient,
  amount: "9007199254740993",
  maxFeeLamports: "21003",
};
function ledgerId({ subject, id }) {
  return createHash("sha256")
    .update(JSON.stringify([subject, id]))
    .digest("hex");
}
const signature = (i) => bs58.encode(Buffer.alloc(64, i));

// Seed a fresh private SQLite schema with historical records. The blob and
// signature fields are placeholders, never supplied to any settlement code.
function sqlite(t, entries) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "merchant-audit-"));
  const path = join(dir, "audit.sqlite");
  let store;
  t.after(() => {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  openPaymentOrderStore({ path, create: true }).close();
  const db = new DatabaseSync(path);
  try {
    const insert = db.prepare("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)");
    const reserve = db.prepare("INSERT INTO consumed VALUES (?,?,?)");
    const credit = db.prepare("INSERT INTO credits VALUES (?,?,?,?,?)");
    for (const [i, [order, state, fee]] of entries.entries()) {
      const id = ledgerId(order);
      const old = state === "expired" || state === "reconcile";
      const issued = Date.now() - (old ? 600000 : 10000);
      insert.run(
        id,
        order.asset,
        sender,
        recipient,
        order.lamports ?? order.amount,
        order.maxFeeLamports,
        Buffer.alloc(order.asset === "SOL" ? 152 : 216, i + 1),
        String(i).padStart(64, "0"),
        301,
        319,
        issued,
        issued + 60000,
        issued + 300000,
      );
      if (state !== "expired" && state !== "open") reserve.run(id, issued + 100, issued + 30000);
      if (state === "paid") credit.run(id, signature(i + 1), 310, fee, issued + 5000);
    }
  } finally {
    db.close();
  }
  store = openPaymentOrderStore({ path });
  return store;
}

function audit(store, orders) {
  return auditMerchantOrders({ store, orders });
}

test("SQLite groups exact SOL and USDC credits and actual fee lamports by asset", async (t) => {
  const more = { ...sol, id: "second-invoice", lamports: "1" };
  const entries = [
    [sol, "paid", 17001],
    [usdc, "paid", 11234],
    [more, "paid", 13],
  ];
  const store = sqlite(t, entries);
  const result = await audit(store, [sol, usdc, more]);
  assert.equal(result.orders, 3);
  assert.equal(result.allCredited, true);
  assert.equal(result.authorizesCredit, false);
  assert.deepEqual(result.issues, []);
  assert.deepEqual(result.totals, {
    SOL: {
      unit: "lamports",
      creditedOrders: 2,
      creditedUnits: "18446744073709551616",
      uncreditedOrders: 0,
      uncreditedUnits: "0",
      recordedFeesLamports: "17014",
    },
    USDC: {
      unit: "micro-USDC",
      creditedOrders: 1,
      creditedUnits: usdc.amount,
      uncreditedOrders: 0,
      uncreditedUnits: "0",
      recordedFeesLamports: "11234",
    },
  });
  assert(Object.isFrozen(result.totals.SOL));
  // The actual handler must locate both scoped rows even with identical local IDs.
  for (const order of [sol, usdc]) {
    const csrf = "a".repeat(64);
    const origin = "https://shop.example";
    const handler = createMerchantHandler({
      origin,
      store,
      sessionFor: () => ({ subject: order.subject, csrf, expiresAt: Date.now() + 60000 }),
      orderFor: () => order,
    });
    const response = await handler(
      new Request(origin + "/payments/status", {
        method: "POST",
        body: JSON.stringify({ id: order.id }),
        headers: {
          cookie: "session=fixture",
          origin,
          "x-csrf-token": csrf,
          "content-type": "application/json",
        },
      }),
    );
    assert.equal(response.status, 200);
    const row = await response.json();
    assert.equal(row.asset, order.asset);
    assert.equal(row.state, "paid");
  }
});

test("open, pending, expired and reconcile balances stay separate from recorded credits", async (t) => {
  const states = ["open", "pending", "expired", "reconcile"];
  const entries = states.map((state) => [{ ...usdc, id: state, amount: "2" }, state]);
  entries.push([usdc, "paid", 2021]);
  const report = await audit(
    sqlite(t, entries),
    entries.map(([o]) => o),
  );
  assert.equal(report.allCredited, false);
  assert.deepEqual(
    report.issues,
    states.map((reason, i) => ({ row: i + 1, reason })),
  );
  assert.equal(report.totals.USDC.creditedUnits, usdc.amount);
  assert.equal(report.totals.USDC.uncreditedUnits, "8");
  assert.equal(report.totals.USDC.uncreditedOrders, 4);
  assert.equal(report.totals.USDC.recordedFeesLamports, "2021");
  assert.equal(report.totals.SOL.creditedUnits, "0");
});

test("missing orders and mismatched terms withhold the entire report's totals", async (t) => {
  const store = sqlite(t, [
    [sol, "paid", 2400],
    [usdc, "paid", 7400],
  ]);
  for (const patch of [
    { lamports: "1" },
    { maxFeeLamports: "41000" },
    { recipient: sender, sender: recipient },
    { slotWindow: { firstSlot: 302, lastSlot: 320 } },
  ]) {
    const result = await audit(store, [usdc, { ...sol, ...patch }, { ...sol, id: "absent" }]);
    assert.equal(result.allCredited, false);
    assert.equal(result.totals, null);
    assert.deepEqual(result.issues, [
      { row: 2, reason: "terms_mismatch" },
      { row: 3, reason: "missing" },
    ]);
  }
});

test("duplicate customer orders across assets reject every occurrence before lookup", async () => {
  let reads = 0;
  const report = await audit(
    {
      status() {
        reads++;
      },
    },
    [sol, { ...usdc, subject: sol.subject }, sol],
  );
  assert.equal(reads, 0);
  assert.equal(report.totals, null);
  assert.deepEqual(
    report.issues,
    [1, 2, 3].map((row) => ({ row, reason: "duplicate_order" })),
  );
});

// The real PostgreSQL adapter, using an in-memory driver that accepts only
// status reads and returns the driver's ordinary int8 strings and bytea.
function postgres(orders, duplicate = false) {
  const rows = new Map(orders.map((o, i) => [ledgerId(o), { o, i }]));
  return openPostgresPaymentOrderStore({
    pool: {
      async connect() {
        return {
          release() {},
          async query(text, args) {
            const command = text.split(" ")[0];
            if (["BEGIN", "SET", "COMMIT", "ROLLBACK"].includes(command)) return { command };
            if (text.startsWith("SELECT floor(")) return { rows: [{ ms: String(Date.now()) }] };
            assert.match(text, /^SELECT o\.\*/);
            const [id] = args;
            if (!rows.has(id)) return { rows: [] };
            const { o, i } = rows.get(id);
            const issued = Date.now() - 15000;
            return {
              rows: [
                {
                  id,
                  asset: o.asset,
                  sender,
                  recipient,
                  units: o.lamports ?? o.amount,
                  max_fee: o.maxFeeLamports,
                  message: Buffer.alloc(o.asset === "SOL" ? 152 : 216),
                  first_slot: "301",
                  last_slot: "319",
                  issued_at: String(issued),
                  sign_by: String(issued + 60000),
                  settle_by: String(issued + 300000),
                  consumed_at: String(issued + 100),
                  review_expires: String(issued + 30000),
                  signature: signature(duplicate ? 1 : i + 1),
                  slot: "304",
                  fee: "15001",
                  credited_at: String(issued + 5000),
                },
              ],
            };
          },
        };
      },
    },
  });
}

test("the asynchronous adapter confirms the original terms and detects duplicated payment IDs", async () => {
  const orders = [sol, usdc];
  const store = postgres(orders);
  const report = await audit(store, orders);
  assert.equal(report.allCredited, true);
  assert.equal(report.totals.USDC.creditedUnits, usdc.amount);
  const changed = await audit(store, [sol, { ...usdc, amount: "1" }]);
  assert.deepEqual(changed.issues, [{ row: 2, reason: "terms_mismatch" }]);
  assert.equal(changed.totals, null);
  const duplicate = await audit(postgres(orders, true), orders);
  assert.equal(duplicate.totals, null);
  assert.deepEqual(
    duplicate.issues,
    [1, 2].map((row) => ({ row, reason: "duplicate_transaction" })),
  );
});

test("malformed credits, incompatible status APIs and private driver errors cannot produce totals", async (t) => {
  const store = sqlite(t, [[sol, "paid", 2400]]);
  for (const patch of [
    { termsMatched: false },
    { asset: "USDC" },
    { id: "private" },
    { signature: "1".repeat(64) },
    { signature: "a".repeat(64) },
    { slot: 320 },
    { fee: 40002 },
    { fee: 1.5 },
    { creditedAt: 1 },
    { creditedAt: Date.now() + 90000 },
    { state: "pending" },
  ]) {
    const report = await audit({ status: (...args) => ({ ...store.status(...args), ...patch }) }, [
      sol,
    ]);
    assert.equal(report.totals, null);
    assert.deepEqual(report.issues, [{ row: 1, reason: "invalid_status" }]);
  }
  const old = await audit({ status: (id) => store.status(id) }, [sol]);
  assert.equal(old.totals, null);
  const diagnostic = [
    sender,
    recipient,
    sol.id,
    sol.subject,
    ledgerId(sol),
    signature(1),
    "private-driver-data",
  ];
  const failed = await audit(
    {
      status: async () => {
        throw Error(diagnostic.join(" "));
      },
    },
    [sol],
  );
  assert.equal(failed.totals, null);
  assert.deepEqual(failed.issues, [{ row: 1, reason: "unavailable" }]);
  const report = JSON.stringify(await audit(store, [sol]));
  for (const token of diagnostic) {
    assert(!JSON.stringify(failed).includes(token));
    assert(!report.includes(token));
  }
});

test("invalid records, unsafe quantities and oversized batches fail before store access", async () => {
  let reads = 0;
  const store = {
    status() {
      reads++;
    },
  };
  for (const orders of [[], null, Array(1001)]) await assert.rejects(audit(store, orders));
  for (const patch of [
    { lamports: "0" },
    { lamports: "01" },
    { lamports: 1 },
    { lamports: "18446744073709551616" },
    { amount: "3" },
    { asset: "USDT" },
    { maxFeeLamports: "0.1" },
    { subject: "" },
    { id: "../order" },
    { review: {} },
  ]) {
    const report = await audit(store, [{ ...sol, ...patch }]);
    assert.equal(report.totals, null);
    assert.deepEqual(report.issues, [{ row: 1, reason: "invalid_order" }]);
  }
  assert.equal(reads, 0);
});

test("the entire batch and nested slot windows are fixed before the first asynchronous read", async () => {
  const orders = [structuredClone(usdc), structuredClone(sol)];
  const store = postgres([usdc, sol]);
  const result = audit(store, orders);
  orders[1].slotWindow.firstSlot = 317;
  orders[1].lamports = "1";
  orders.reverse();
  const report = await result;
  assert.equal(report.totals.SOL.creditedUnits, sol.lamports);
});
