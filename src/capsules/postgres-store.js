// A shared ledger for independent Node services. The application supplies its
// own pg.Pool connected to a single primary and owns the pool's lifetime.
export { createSettlementReader } from "./settlement-reader.js";
import {
  check,
  storeConfig,
  orderId,
  terms,
  prepareOrder,
  checkCreated,
  statusOf,
  reservation,
  signingDeadline,
  checkConsumed,
  snapshotEvidence,
  verifyOrderPayment,
  checkSnapshot,
} from "./order-policy.js";

const lookup = `SELECT o.*, c.consumed_at, c.review_expires,
  p.signature, p.slot, p.fee, p.credited_at
  FROM qavvi_orders.orders o
  LEFT JOIN qavvi_orders.consumed c USING (id)
  LEFT JOIN qavvi_orders.credits p USING (id) WHERE o.id = $1`;
const clock = "floor(extract(epoch from clock_timestamp()) * 1000)::bigint";
const numeric = [
  "first_slot",
  "last_slot",
  "issued_at",
  "sign_by",
  "settle_by",
  "consumed_at",
  "review_expires",
  "slot",
  "fee",
  "credited_at",
];

// pg returns int8 as decimal text by default. Never install global parsers
// or convert the raw token amounts to JavaScript numbers.
function integer(value) {
  const n = Number(value);
  check(
    Number.isSafeInteger(n) && n > 0 && String(n) === String(value),
    "Invalid ledger timestamp or amount.",
  );
  return n;
}

async function read(query, id) {
  const { rows } = await query(lookup, [id]);
  check(rows.length < 2);
  const row = rows[0];
  if (!row) return;
  check(
    row.id === id && Buffer.isBuffer(row.message),
    "Invalid payment order.",
  );
  for (const key of numeric)
    if (row[key] !== null) row[key] = integer(row[key]);
  return row;
}

function unavailable() {
  return Object.assign(
    Error(
      "Payment ledger unavailable. Check the order status before continuing.",
    ),
    {
      code: "QAVVI_LEDGER_UNAVAILABLE",
    },
  );
}

async function time(query) {
  const { rows } = await query("SELECT " + clock + " AS ms");
  const server = integer(rows[0].ms);
  const local = Date.now();
  check(
    Math.abs(server - local) <= 5000,
    "Check the database and application clocks.",
  );
  return Math.max(server, local);
}

export function openPostgresPaymentOrderStore(options) {
  const { pool, witness } = storeConfig(options, ["pool"]);
  check(
    typeof pool?.connect === "function",
    "Provide a PostgreSQL connection pool.",
  );

  async function transaction(id, lock, task) {
    let client;
    try {
      client = await pool.connect();
    } catch {
      throw unavailable();
    }
    let discard;
    // Driver diagnostics can contain query parameters and connection strings.
    async function query(text, values) {
      try {
        return await client.query(text, values);
      } catch {
        throw unavailable();
      }
    }
    try {
      await query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await query("SET LOCAL search_path = pg_catalog");
      await query("SET LOCAL lock_timeout = '1s'");
      await query("SET LOCAL statement_timeout = '5s'");
      await query("SET LOCAL idle_in_transaction_session_timeout = '5s'");
      await query("SET LOCAL synchronous_commit = on");
      if (lock) {
        // Same ID serializes across application replicas. Constraints remain
        // authoritative across IDs. Never hold the lock across a network read.
        await query(
          "SELECT pg_advisory_xact_lock(hashtextextended('qavvi_orders:' || $1::text, 0))",
          [id],
        );
      }
      const result = await task(query);
      const committed = await query("COMMIT");
      check(
        committed.command === "COMMIT",
        "Payment ledger commit unconfirmed.",
      );
      return result;
    } catch (error) {
      try {
        await query("ROLLBACK");
      } catch {
        discard = unavailable();
      }
      throw error;
    } finally {
      try {
        client.release(discard);
      } catch {
        throw unavailable();
      }
    }
  }

  async function status(id, expected, mode) {
    orderId(id);
    const required = expected === undefined ? null : terms(expected);
    return transaction(id, false, async (query) => {
      const row = await read(query, id);
      if (row) return statusOf(row, await time(query), required, mode);
    });
  }

  async function create(input) {
    const validated = terms(input);
    const { id } = validated;
    check(!(await status(id)), "Payment order already exists.");
    const { order, issued, values } = await prepareOrder(validated);
    await transaction(id, true, async (query) => {
      checkCreated(issued, order.signBy, await time(query));
      const result = await query(
        `INSERT INTO qavvi_orders.orders
        (id,asset,sender,recipient,units,max_fee,message,digest,first_slot,
         last_slot,issued_at,sign_by,settle_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        ON CONFLICT DO NOTHING`,
        values,
      );
      check(result.rowCount === 1, "Payment order already exists.");
      checkCreated(issued, order.signBy, await time(query));
    });
    checkCreated(issued, order.signBy, Date.now());
    return order;
  }

  async function consume(input) {
    const { id, hash, expiresAt } = reservation(input);
    const deadline = await transaction(id, true, async (query) => {
      const row = await read(query, id);
      const now = await time(query);
      const until = signingDeadline(row, hash, expiresAt, now);
      if (!until) return 0;
      const result = await query(
        `INSERT INTO qavvi_orders.consumed (id,consumed_at,review_expires)
        VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [id, now, expiresAt],
      );
      return result.rowCount === 1 && (await time(query)) < until ? until : 0;
    });
    // Never issue approval on a lost acknowledgement or a late commit. A
    // committed reservation remains consumed even when approval is refused.
    return deadline !== 0 && Date.now() < deadline;
  }

  async function settle(input, claim) {
    const evidence = snapshotEvidence(input);
    const { id } = evidence;
    async function consumed(query) {
      return checkConsumed(await read(query, id), await time(query), claim);
    }
    const row = await transaction(id, false, consumed);
    const payment = await verifyOrderPayment(row, evidence, witness);
    return transaction(id, true, async (query) => {
      const latest = await consumed(query);
      const { rows } = await query(
        "SELECT id FROM qavvi_orders.credits WHERE signature = $1",
        [payment.signature],
      );
      checkSnapshot(row, payment, latest, rows[0]);
      const now = await time(query);
      if (!claim) {
        return Object.freeze({
          order: statusOf(latest, now),
          settlement: payment,
          authorizesCredit: false,
        });
      }
      checkConsumed(latest, now, true);
      const result = await query(
        `INSERT INTO qavvi_orders.credits (id,signature,slot,fee,credited_at)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
        [id, payment.signature, payment.slot, payment.fee, now],
      );
      check(result.rowCount === 1, "Payment already credited.");
      checkConsumed(latest, await time(query), true);
      return payment;
    });
  }

  return Object.freeze({
    create,
    consume,
    status,
    verifyAndClaim: (input) => settle(input, true),
    reconcile: (input) => settle(input, false),
  });
}
