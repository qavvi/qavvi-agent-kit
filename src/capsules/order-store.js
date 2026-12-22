// Node-only merchant ledger. The public API exposes no raw database handle,
// unsigned approval override, RPC selection, signing or transaction submission.
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  mainnetBlockhash,
  mainnetGenesis,
  mainnetSettlementRpc,
} from "./devnet-rpc.js";
import { verifyMainnetPayment } from "./payment-settlement.js";
import { wallet } from "./payment-terms.js";
import { createTransferMessage } from "./transfer.js";
import { createMainnetUsdcPayment, usdcMint } from "./usdc.js";
import { verifyMainnetUsdcPayment } from "./usdc-settlement.js";
import { amount as units, fields } from "./wire.js";

const app = 0x514f5244; // QORD
const version = 1;
const windowSlots = 300;
const signLifetime = 60_000;
const settleLifetime = 300_000;

function check(ok, message = "Invalid payment order.") {
  if (!ok) throw Error(message);
}

function orderId(id) {
  check(
    typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id),
    "Invalid payment order ID.",
  );
  return id;
}

function digest(challenge) {
  check(
    typeof challenge === "string" && /^[0-9a-f]{64}$/.test(challenge),
    "Invalid payment challenge.",
  );
  return createHash("sha256").update(challenge).digest("hex");
}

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
  const { path, create } = fields(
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
  return { file, identity, create };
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

function state(row, now) {
  if (row.signature !== null) return "paid";
  if (row.consumed_at !== null)
    return now < row.settle_by ? "pending" : "reconcile";
  return now < row.sign_by ? "open" : "expired";
}

function statusOf(row, now) {
  return Object.freeze({
    id: row.id,
    asset: row.asset,
    state: state(row, now),
    firstSlot: row.first_slot,
    lastSlot: row.last_slot,
    signBy: row.sign_by,
    settleBy: row.settle_by,
    ...(row.signature !== null && {
      signature: row.signature,
      slot: row.slot,
      fee: row.fee,
      creditedAt: row.credited_at,
    }),
  });
}

function terms(input) {
  const asset = Object.getOwnPropertyDescriptor(input ?? {}, "asset")?.value;
  check(asset === "SOL" || asset === "USDC", "Expected SOL or USDC.");
  const valueKey = asset === "SOL" ? "lamports" : "amount";
  const keys = [
    "id",
    "asset",
    "sender",
    "recipient",
    valueKey,
    "maxFeeLamports",
  ];
  const limited = Object.hasOwn(input, "slotWindow");
  const {
    id,
    sender,
    recipient,
    [valueKey]: value,
    maxFeeLamports,
    slotWindow,
  } = fields(input, limited ? [...keys, "slotWindow"] : keys);
  orderId(id);
  check(wallet(sender) !== wallet(recipient));
  units(value);
  units(maxFeeLamports);
  const slots = limited ? fields(slotWindow, ["firstSlot", "lastSlot"]) : null;
  if (slots)
    check(
      Number.isSafeInteger(slots.firstSlot) &&
        Number.isSafeInteger(slots.lastSlot) &&
        slots.firstSlot > 0 &&
        slots.lastSlot >= slots.firstSlot &&
        slots.lastSlot - slots.firstSlot < windowSlots,
      "Invalid payment slot window.",
    );
  return { id, asset, sender, recipient, value, maxFeeLamports, slots };
}

export function openPaymentOrderStore(options) {
  const { file, identity, create: fresh } = databasePath(options);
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

  function status(id) {
    orderId(id);
    return transaction(false, (now) => {
      const row = db.prepare(lookup).get(id);
      if (!row) return undefined;
      return statusOf(row, now);
    });
  }

  async function create(input) {
    const { id, asset, sender, recipient, value, maxFeeLamports, slots } =
      terms(input);
    check(!status(id), "Payment order already exists.");
    if ((await mainnetSettlementRpc("getGenesisHash", [])) !== mainnetGenesis)
      throw Error("Unexpected Solana network.");
    const issued = Date.now();
    const block = await mainnetBlockhash();
    const context = block?.context?.slot;
    check(
      Number.isSafeInteger(context) &&
        context > 0 &&
        Number.isSafeInteger(context + windowSlots),
      "Invalid mainnet blockhash slot.",
    );
    const firstSlot = Math.max(context + 1, slots?.firstSlot ?? context + 1);
    const lastSlot = Math.min(
      context + windowSlots,
      slots?.lastSlot ?? context + windowSlots,
    );
    check(
      firstSlot <= lastSlot,
      "Payment slot window does not overlap the current blockhash.",
    );
    const recentBlockhash = block?.value?.blockhash;
    const amounts = asset === "SOL" ? { lamports: value } : { amount: value };
    const transfer = { sender, recipient, ...amounts };
    const message =
      asset === "SOL"
        ? createTransferMessage({ ...transfer, recentBlockhash, format: "v0" })
        : createMainnetUsdcPayment({ ...transfer, recentBlockhash });
    const challenge = randomBytes(32).toString("hex");
    const signBy = issued + signLifetime;
    const settleBy = issued + settleLifetime;
    transaction(true, (now) => {
      check(
        now >= issued && now < signBy,
        "Payment order expired during creation.",
      );
      db.prepare("INSERT INTO orders VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        id,
        asset,
        sender,
        recipient,
        value,
        maxFeeLamports,
        message,
        digest(challenge),
        firstSlot,
        lastSlot,
        issued,
        signBy,
        settleBy,
      );
    });
    return Object.freeze({
      id,
      asset,
      payment: Object.freeze({ ...transfer, message, challenge }),
      maxFeeLamports,
      firstSlot,
      lastSlot,
      signBy,
      settleBy,
    });
  }

  function consume(input) {
    const { id, challenge, expiresAt } = fields(input, [
      "id",
      "challenge",
      "expiresAt",
    ]);
    orderId(id);
    const hash = digest(challenge);
    check(Number.isSafeInteger(expiresAt), "Invalid review deadline.");
    const deadline = transaction(true, (now) => {
      const row = db.prepare(lookup).get(id);
      if (
        !row ||
        row.digest !== hash ||
        now < row.issued_at ||
        state(row, now) !== "open" ||
        expiresAt <= now ||
        expiresAt > now + 90_000
      )
        return 0;
      db.prepare("INSERT INTO consumed VALUES (?,?,?)").run(id, now, expiresAt);
      return Math.min(row.sign_by, expiresAt);
    });
    // If the commit outlives the review, burn the challenge and refuse signing.
    return deadline !== 0 && Date.now() < deadline;
  }

  function consumed(id, now) {
    const row = db.prepare(lookup).get(id);
    check(
      row &&
        row.consumed_at !== null &&
        row.consumed_at >= row.issued_at &&
        row.consumed_at < row.sign_by &&
        now >= row.consumed_at,
      "No pending payment for this order.",
    );
    return row;
  }

  function pending(id, now) {
    const row = consumed(id, now);
    check(state(row, now) === "pending", "No pending payment for this order.");
    return row;
  }

  async function verifyEvidence(input, read) {
    const { id, review, signature } = fields(input, [
      "id",
      "review",
      "signature",
    ]);
    orderId(id);
    const row = transaction(false, (now) => read(id, now));
    // Only the digest is stored. Authenticate the disclosed challenge before
    // passing it to the pinned verifier. All other terms come from SQLite.
    const saved = structuredClone(review);
    const challenge = saved?.challenge;
    check(
      digest(challenge) === row.digest,
      "Payment challenge does not match this order.",
    );
    // Match the deadline consumed by the wallet callback to the very same
    // receipt authenticated below. Use the wallet's 15 s clock allowance.
    const receipt = saved?.capsule?.evidence?.receipt;
    check(
      Number.isSafeInteger(receipt?.issuedAt) &&
        receipt.issuedAt >= row.issued_at - 15_000 &&
        receipt.issuedAt <= row.consumed_at + 15_000 &&
        receipt.expiresAt === row.review_expires,
      "Payment review does not match the consumed signing window.",
    );
    const sol = row.asset === "SOL";
    const verify = sol ? verifyMainnetPayment : verifyMainnetUsdcPayment;
    const payment = await verify({
      review: saved,
      expectedSignature: signature,
      expectedMessage: row.message,
      expectedChallenge: challenge,
      sender: row.sender,
      recipient: row.recipient,
      maxFeeLamports: row.max_fee,
      ...(sol ? { lamports: row.units } : { amount: row.units }),
    });
    check(
      payment.signature === signature &&
        payment.network === "mainnet-beta" &&
        payment.hardwareVerified === true &&
        payment.sender === row.sender &&
        payment.recipient === row.recipient &&
        Number.isSafeInteger(payment.fee) &&
        payment.fee > 0 &&
        BigInt(payment.fee) <= units(row.max_fee) &&
        Number.isSafeInteger(payment.slot) &&
        payment.slot >= row.first_slot &&
        payment.slot <= row.last_slot &&
        (sol
          ? payment.kind === "sol-transfer" && payment.lamports === row.units
          : payment.kind === "spl-transfer" &&
            payment.amount === row.units &&
            payment.mint === usdcMint &&
            payment.decimals === 6),
      "Finalized payment does not match the merchant order.",
    );
    return { row, payment };
  }

  // Only the append of a matching credit may change these facts during RPC.
  function recheck(row, payment, latest) {
    const credit = ["signature", "slot", "fee", "credited_at"];
    check(
      Object.keys(row).every((key) => {
        if (row.signature === null && credit.includes(key)) return true;
        if (key === "message")
          return Buffer.from(row.message).equals(latest.message);
        return latest[key] === row[key];
      }),
      "Payment terms changed during verification.",
    );
    const existing = db
      .prepare("SELECT id FROM credits WHERE signature=?")
      .get(payment.signature);
    check(
      latest.signature === null
        ? !existing
        : existing?.id === row.id &&
            latest.signature === payment.signature &&
            latest.slot === payment.slot &&
            latest.fee === payment.fee,
      "Finalized payment conflicts with a recorded credit.",
    );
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
