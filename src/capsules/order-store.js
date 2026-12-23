// Node-only merchant ledger. The public API exposes no raw database handle,
// unsigned approval override, RPC selection, signing or transaction submission.
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

const app = 0x514f5244; // QORD
const version = 1;
// Separate append-only records for each stage. One global namespace protects
// IDs, challenges, messages and transaction IDs across both asset profiles.
const schema = [
  `CREATE TABLE orders (
    id TEXT PRIMARY KEY,
    asset TEXT NOT NULL CHECK (asset IN ('SOL', 'USDC')),
    sender TEXT NOT NULL, recipient TEXT NOT NULL CHECK (recipient != sender),
    units TEXT NOT NULL, max_fee TEXT NOT NULL,
    message BLOB NOT NULL UNIQUE CHECK (length(message) = CASE asset WHEN 'SOL' THEN 152 ELSE 216 END),
    digest TEXT NOT NULL UNIQUE CHECK (length(digest) = 64),
    first_slot INTEGER NOT NULL CHECK (first_slot > 0),
    last_slot INTEGER NOT NULL CHECK (last_slot BETWEEN first_slot AND first_slot + 299),
    issued_at INTEGER NOT NULL CHECK (issued_at > 0),
    sign_by INTEGER NOT NULL CHECK (sign_by = issued_at + 60000),
    settle_by INTEGER NOT NULL CHECK (settle_by = issued_at + 300000)
  ) STRICT`,
  `CREATE TABLE consumed (
    id TEXT PRIMARY KEY REFERENCES orders(id),
    consumed_at INTEGER NOT NULL,
    review_expires INTEGER NOT NULL CHECK (review_expires > consumed_at)
  ) STRICT`,
  `CREATE TABLE credits (
    id TEXT PRIMARY KEY REFERENCES consumed(id),
    signature TEXT NOT NULL UNIQUE,
    slot INTEGER NOT NULL CHECK (slot > 0),
    fee INTEGER NOT NULL CHECK (fee > 0),
    credited_at INTEGER NOT NULL
  ) STRICT`,
  ...["orders", "consumed", "credits"].flatMap((table) =>
    ["UPDATE", "DELETE"].map(
      (verb) =>
        `CREATE TRIGGER ${table}_no_${verb} BEFORE ${verb} ON ${table}
      BEGIN SELECT RAISE(ABORT, 'Payment records are immutable'); END`,
    ),
  ),
];

function checkParent(file) {
  const dir = dirname(file);
  const parent = lstatSync(dir);
  check(
    realpathSync(dir) === dir &&
      parent.isDirectory() &&
      parent.uid === process.getuid() &&
      (parent.mode & 0o077) === 0,
    "Use a private owner-only order directory.",
  );
}

function identify(file) {
  checkParent(file);
  const stat = lstatSync(file, { bigint: true });
  check(
    stat.isFile() &&
      stat.nlink === 1n &&
      stat.uid === BigInt(process.getuid()) &&
      (stat.mode & 0o777n) === 0o600n,
    "Unsafe payment order database.",
  );
  return stat;
}

function databasePath(options) {
  const explicit = Object.hasOwn(options ?? {}, "create");
  const { path, create, witness } = storeConfig(
    options,
    explicit ? ["path", "create"] : ["path"],
  );
  check(
    typeof path === "string" &&
      isAbsolute(path) &&
      resolve(path) === path &&
      typeof process.getuid === "function" &&
      constants.O_NOFOLLOW &&
      (!explicit || typeof create === "boolean"),
    "Use an absolute POSIX file path.",
  );
  const file =
    process.platform === "darwin" && /^\/(tmp|var)\//.test(path)
      ? "/private" + path
      : path;
  if (create) {
    checkParent(file);
    for (const suffix of ["-journal", "-shm", "-wal"]) {
      check(
        !lstatSync(file + suffix, { throwIfNoEntry: false }),
        "Unexpected SQLite recovery files.",
      );
    }
    closeSync(
      openSync(
        file,
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
        0o600,
      ),
    );
  }
  const identity = identify(file);
  check(
    create ? identity.size === 0n : identity.size > 0n,
    "Missing payment order database.",
  );
  return { file, identity, create, witness };
}

// Every migration, including initial provisioning, happens under an exclusive
// writer transaction. Never adopt an empty or unrelated pre-existing database.
function initialize(db, create) {
  if (create) {
    check(db.prepare("PRAGMA user_version").get().user_version === 0);
    for (const sql of schema) db.exec(sql);
    db.exec(`PRAGMA application_id=${app}; PRAGMA user_version=${version};`);
  }
  const rows = db
    .prepare(
      "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid LIMIT ?",
    )
    .all(schema.length + 1);
  check(
    db.prepare("PRAGMA application_id").get().application_id === app &&
      db.prepare("PRAGMA user_version").get().user_version === version &&
      rows.length === schema.length &&
      rows.every((row, i) => row.sql === schema[i]) &&
      db.prepare("PRAGMA quick_check(1)").get().quick_check === "ok" &&
      !db.prepare("PRAGMA foreign_key_check").get(),
    "Unknown or damaged payment order database.",
  );
}

const lookup = `SELECT o.*, c.consumed_at, c.review_expires, p.signature, p.slot, p.fee, p.credited_at
FROM orders o LEFT JOIN consumed c USING(id) LEFT JOIN credits p USING(id) WHERE o.id=?`;

export function openPaymentOrderStore(options) {
  const { file, identity, create: fresh, witness } = databasePath(options);
  const db = new DatabaseSync(file);
  let schemaCookie,
    closed = false;
  function close() {
    if (closed) return;
    db.close();
    closed = true;
  }
  function current() {
    check(!closed, "Payment order store is closed.");
    const stat = identify(file);
    check(
      stat.dev === identity.dev && stat.ino === identity.ino,
      "Payment order database was replaced.",
    );
  }
  function transaction(write, action) {
    current();
    db.exec(write ? "BEGIN IMMEDIATE" : "BEGIN");
    try {
      current();
      if (schemaCookie !== undefined) {
        check(
          db.prepare("PRAGMA schema_version").get().schema_version ===
            schemaCookie &&
            db.prepare("PRAGMA application_id").get().application_id === app &&
            db.prepare("PRAGMA user_version").get().user_version === version,
          "Payment order database changed.",
        );
      }
      // Sample after acquiring the lock. A blocked call cannot extend a deadline.
      const result = action(Date.now());
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        close();
      }
      throw error;
    }
  }

  try {
    db.exec(`PRAGMA busy_timeout=1000; PRAGMA trusted_schema=OFF;
      PRAGMA foreign_keys=ON; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON;`);
    check(
      db.prepare("PRAGMA journal_mode").get().journal_mode === "delete" &&
        db.prepare("PRAGMA foreign_keys").get().foreign_keys === 1,
      "Unsupported SQLite configuration.",
    );
    transaction(true, () => {
      initialize(db, fresh);
      schemaCookie = db.prepare("PRAGMA schema_version").get().schema_version;
    });
  } catch (error) {
    close();
    throw error;
  }

  function status(id, expected, mode) {
    orderId(id);
    const required = expected === undefined ? null : terms(expected);
    return transaction(false, (now) => {
      const row = db.prepare(lookup).get(id);
      if (!row) return undefined;
      return statusOf(row, now, required, mode);
    });
  }

  async function create(input) {
    const validated = terms(input);
    check(!status(validated.id), "Payment order already exists.");
    const { order, issued, values } = await prepareOrder(validated);
    transaction(true, (now) => {
      checkCreated(issued, order.signBy, now);
      db.prepare("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        ...values,
      );
    });
    return order;
  }

  function consume(input) {
    const { id, hash, expiresAt } = reservation(input);
    const deadline = transaction(true, (now) => {
      const row = db.prepare(lookup).get(id);
      const until = signingDeadline(row, hash, expiresAt, now);
      if (until)
        db.prepare("INSERT INTO consumed VALUES (?,?,?)").run(
          id,
          now,
          expiresAt,
        );
      return until;
    });
    return deadline !== 0 && Date.now() < deadline;
  }

  function consumed(id, now) {
    return checkConsumed(db.prepare(lookup).get(id), now, false);
  }

  function pending(id, now) {
    return checkConsumed(db.prepare(lookup).get(id), now, true);
  }

  async function verifyEvidence(input, read) {
    const evidence = snapshotEvidence(input);
    const row = transaction(false, (now) => read(evidence.id, now));
    return { row, payment: await verifyOrderPayment(row, evidence, witness) };
  }

  function recheck(row, payment, latest) {
    const existing = db
      .prepare("SELECT id FROM credits WHERE signature=?")
      .get(payment.signature);

    checkSnapshot(row, payment, latest, existing);
  }

  async function verifyAndClaim(input) {
    const { row, payment } = await verifyEvidence(input, pending);
    // No network or external fulfillment inside the write transaction.
    return transaction(true, (now) => {
      recheck(row, payment, pending(row.id, now));
      db.prepare("INSERT INTO credits VALUES (?,?,?,?,?)").run(
        row.id,
        payment.signature,
        payment.slot,
        payment.fee,
        now,
      );
      return payment;
    });
  }

  // Expiration disables automatic credit, not a historical check. Repeat the
  // read after RPC so a competing claim cannot leave the caller with stale state.
  async function reconcile(input) {
    const { row, payment } = await verifyEvidence(input, consumed);
    return transaction(false, (now) => {
      const latest = consumed(row.id, now);
      recheck(row, payment, latest);
      return Object.freeze({
        order: statusOf(latest, now),
        settlement: payment,
        authorizesCredit: false,
      });
    });
  }

  return Object.freeze({
    create,
    consume,
    verifyAndClaim,
    reconcile,
    status,
    close,
  });
}
