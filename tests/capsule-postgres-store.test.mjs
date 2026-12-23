import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  exerciseWitness,
  invalidWitnesses,
  paymentFixture,
  prepareOrder,
  terms,
  witnessFixture,
} from "./order-witness-fixture.mjs";
const { openPostgresPaymentOrderStore: open } = await import(
  "qavvi-agent-kit/solana/postgres-store"
);

// Driver errors must not leak diagnostics, silently retry, or return success
// for an acknowledgement the server cannot confirm. SQL and concurrency are
// exercised separately with a real primary in scripts/postgres-check.
function driver(fail, respond) {
  const events = [];
  const diagnostic = new Error("internal driver detail");
  const pool = {
    async connect() {
      events.push("connect");
      if (fail === "connect") throw diagnostic;
      return {
        async query(text, values) {
          const verb = text.split(" ")[0];
          events.push(verb);
          if (fail === verb || (verb === "SELECT" && fail === "ROLLBACK"))
            throw diagnostic;
          return {
            rows: [],
            rowCount: 0,
            command: fail === "aborted" ? "ROLLBACK" : verb,
            ...respond?.(text, values),
          };
        },
        release(error) {
          events.push(error ? "discard" : "release");
          if (fail === "release") throw diagnostic;
        },
      };
    },
  };
  return { store: open({ pool }), events, pool };
}

test("no connection lease for malformed ledger requests", async () => {
  const { store, events } = driver();
  assert.throws(() => open({ pool: { query() {} } }));
  await assert.rejects(store.status(""));
  await assert.rejects(store.status("id", { id: "id" }));
  await assert.rejects(
    store.consume({ id: "id", challenge: "x", expiresAt: 3 }),
  );
  await assert.rejects(store.verifyAndClaim({ id: "bad" }));
  assert.deepEqual(events, []);
});

test("driver errors never expose diagnostics, retry or report a successful read", async () => {
  for (const failure of [
    "connect",
    "BEGIN",
    "SET",
    "SELECT",
    "COMMIT",
    "ROLLBACK",
    "release",
  ]) {
    const { store, events } = driver(failure);
    await assert.rejects(store.status("id"), (error) => {
      assert.equal(error.code, "QAVVI_LEDGER_UNAVAILABLE");
      assert.doesNotMatch(error.stack, /internal driver detail/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(events.filter((v) => v === "connect").length, 1);
    assert.equal(
      events.at(-1),
      failure === "ROLLBACK"
        ? "discard"
        : failure === "connect"
          ? "connect"
          : "release",
    );
  }
});

test("an aborted commit never counts as an empty ledger", async () => {
  const { store, events } = driver("aborted");
  await assert.rejects(store.status("id"), /commit unconfirmed/);
  assert.deepEqual(events.slice(-3), ["COMMIT", "ROLLBACK", "release"]);
  assert.equal(await driver().store.status("id"), undefined);
});

test("invalid witness settings never lease a PostgreSQL connection", () => {
  const { pool, events } = driver();
  for (const settlementWitness of invalidWitnesses()) {
    assert.throws(() => open({ pool, settlementWitness }), /separate HTTPS/);
  }
  assert.deepEqual(events, []);
});

// One already-consumed order as pg would return it. The real database suite
// handles DDL, transaction isolation and competing writers separately.
for (const asset of ["SOL", "USDC"]) {
  test(
    asset + " PostgreSQL checks both sources outside the connection lease",
    async (t) => {
      const { rpc, sol, usdc, evidence } = paymentFixture(t);
      const args = asset === "SOL" ? sol : usdc;
      const { order, issued } = await prepareOrder(terms(args));
      const input = await evidence(order);
      const { payment } = order;
      const row = {
        id: order.id,
        asset,
        sender: payment.sender,
        recipient: payment.recipient,
        units: payment.lamports ?? payment.amount,
        max_fee: order.maxFeeLamports,
        message: Buffer.from(payment.message),
        digest: createHash("sha256").update(payment.challenge).digest("hex"),
        issued_at: String(issued),
        first_slot: String(order.firstSlot),
        last_slot: String(order.lastSlot),
        sign_by: String(order.signBy),
        settle_by: String(order.settleBy),
        consumed_at: String(Date.now()),
        review_expires: String(input.review.capsule.evidence.receipt.expiresAt),
        signature: null,
        slot: null,
        fee: null,
        credited_at: null,
      };
      const { events, pool } = driver(undefined, (sql, values) => {
        if (sql.startsWith("SELECT o.*"))
          return { rows: [{ ...row, message: Buffer.from(row.message) }] };
        if (sql.endsWith(" AS ms"))
          return { rows: [{ ms: String(Date.now()) }] };
        if (sql.startsWith("SELECT id FROM qavvi_orders.credits"))
          return { rows: row.signature === values[0] ? [{ id: row.id }] : [] };
        if (sql.startsWith("INSERT INTO qavvi_orders.credits")) {
          const [id, signature, slot, fee, credited_at] = values;
          assert.equal(row.id, id);
          assert.equal(row.signature, null);
          Object.assign(row, { signature, slot, fee, credited_at });
          return { rowCount: 1 };
        }
      });
      const witness = witnessFixture();
      witness.onRead = () => {
        assert.equal(events.at(-1), "release");
        assert.equal(
          events.filter((v) => v === "connect").length,
          events.filter((v) => v === "release").length,
        );
      };
      const store = open({ pool, settlementWitness: witness.config });
      await exerciseWitness({
        store,
        input,
        rpc,
        witness,
        unchanged() {
          assert.equal(row.signature, null);
          assert.ok(!events.includes("INSERT"));
        },
      });
      assert.equal(events.filter((v) => v === "INSERT").length, 1);
    },
  );
}
