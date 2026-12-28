// Local accounting only. The caller must verify the evidence and derive every
// field from the same approved operation, then reserve before signing.
// A reservation consumes the transfer budget even if the outcome is unknown.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { wallet } from "../../src/capsules/payment-terms.js";
import { amount as units, fields } from "../../src/capsules/wire.js";

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function digest(value) {
  return createHash("sha256").update(value).digest("hex");
}

function origin(value) {
  check(
    typeof value === "string" &&
      value.startsWith("https://") &&
      !value.includes("*") &&
      new URL(value).origin === value,
    "Expected a canonical HTTPS origin.",
  );
  return value;
}

function distinct(values, validate) {
  const error = "Expected a nonempty list of distinct values.";
  check(
    Array.isArray(values) &&
      Object.getPrototypeOf(values) === Array.prototype &&
      values.length > 0 &&
      Reflect.ownKeys(values).length === values.length + 1,
    error,
  );
  const result = new Set();
  for (let i = 0; i < values.length; i++) {
    const item = Object.getOwnPropertyDescriptor(values, i);
    check(item?.enumerable && Object.hasOwn(item, "value"), error);
    result.add(validate(item.value));
  }
  check(result.size === values.length, error);
  return [...result].sort();
}

function snapshot(input) {
  const { origins, payees, limits, maxFeeLamports } = fields(input, [
    "origins",
    "payees",
    "limits",
    "maxFeeLamports",
  ]);
  const assets = ["SOL", "USDC"].filter((asset) =>
    Object.hasOwn(limits ?? {}, asset),
  );
  check(assets.length, "Expected SOL or USDC limits.");
  const caps = fields(limits, assets);
  for (const asset of assets) {
    const cap = fields(caps[asset], ["perCall", "daily"]);
    check(
      units(cap.perCall) <= units(cap.daily),
      "Per-call limit exceeds daily limit.",
    );
    caps[asset] = cap;
  }
  units(maxFeeLamports);
  return {
    origins: distinct(origins, origin),
    payees: distinct(payees, wallet),
    limits: caps,
    maxFeeLamports,
  };
}

const schema = [
  "CREATE TABLE budget (id INTEGER PRIMARY KEY CHECK (id = 1), policy TEXT NOT NULL) STRICT",
  `CREATE TABLE reservations (
    operation TEXT PRIMARY KEY, binding TEXT NOT NULL UNIQUE,
    day TEXT NOT NULL, asset TEXT NOT NULL CHECK (asset IN ('SOL', 'USDC')),
    amount TEXT NOT NULL, max_fee TEXT NOT NULL
  ) STRICT`,
  "CREATE INDEX daily ON reservations(day, asset)",
];

// Provision once. Never turn a missing, empty or replaced ledger into fresh
// spending authority. As with the order store, use trusted local POSIX storage.
function ledger(path, create) {
  if (path === ":memory:") return { file: path, fresh: true, current() {} };
  check(
    typeof path === "string" &&
      isAbsolute(path) &&
      resolve(path) === path &&
      typeof process.getuid === "function",
    "Expected an absolute POSIX budget path.",
  );
  const file =
    process.platform === "darwin" && /^\/(tmp|var)\//.test(path)
      ? "/private" + path
      : path;
  const dir = dirname(file);
  function checkDirectory() {
    const parent = lstatSync(dir);
    check(
      parent.isDirectory() &&
        realpathSync(dir) === dir &&
        parent.uid === process.getuid() &&
        (parent.mode & 0o077) === 0,
      "Use a private owner-only budget directory.",
    );
  }
  checkDirectory();
  if (create) {
    for (const suffix of ["-journal", "-shm", "-wal"]) {
      check(
        !lstatSync(file + suffix, { throwIfNoEntry: false }),
        "Unexpected recovery files.",
      );
    }
    closeSync(openSync(file, "wx", 0o600));
  }
  const original = lstatSync(file, { bigint: true });
  check(
    create ? original.size === 0n : original.size > 0n,
    "Invalid budget file.",
  );
  function current() {
    checkDirectory();
    const stat = lstatSync(file, { bigint: true });
    check(
      stat.isFile() &&
        stat.nlink === 1n &&
        stat.uid === BigInt(process.getuid()) &&
        (stat.mode & 0o777n) === 0o600n &&
        stat.dev === original.dev &&
        stat.ino === original.ino,
      "Unsafe or replaced budget database.",
    );
  }
  current();
  return { file, fresh: create, current };
}

export function openBudget(options) {
  const keys = ["path", "policy"];
  if (Object.hasOwn(options ?? {}, "create")) keys.push("create");
  const { path, policy: input, create = false } = fields(options, keys);
  check(typeof create === "boolean", "Invalid budget creation flag.");
  const policy = snapshot(input);
  const pin = digest(JSON.stringify(policy));
  const { file, fresh, current } = ledger(path, create);
  const db = new DatabaseSync(file);
  let closed = false;

  function close() {
    if (!closed) db.close();
    closed = true;
  }

  function transaction(action) {
    check(!closed, "Budget is closed.");
    current();
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      current();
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

  function checkPolicy() {
    check(
      db.prepare("SELECT policy FROM budget WHERE id = 1").get()?.policy ===
        pin,
      "Budget policy mismatch.",
    );
  }

  try {
    db.exec(`PRAGMA busy_timeout=2000; PRAGMA trusted_schema=OFF;
      PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON;`);
    transaction(() => {
      if (fresh) {
        for (const sql of schema) db.exec(sql);
        db.prepare("INSERT INTO budget VALUES (1, ?)").run(pin);
      }
      const rows = db
        .prepare(
          "SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY rowid LIMIT ?",
        )
        .all(schema.length + 1);
      check(
        rows.length === schema.length &&
          rows.every((row, i) => row.sql === schema[i]) &&
          db.prepare("PRAGMA quick_check(1)").get().quick_check === "ok",
        "Unknown or damaged budget database.",
      );
      checkPolicy();
    });
  } catch (error) {
    close();
    throw error;
  }

  function allowedPayee(value) {
    check(policy.payees.includes(value), "Payee outside budget policy.");
    return value;
  }

  function reserve(input) {
    const target = Object.hasOwn(input ?? {}, "payees") ? "payees" : "payee";
    const terms = fields(input, [
      "operationId",
      "binding",
      "origin",
      target,
      "asset",
      "amount",
      "maxFeeLamports",
    ]);
    const { operationId, binding, origin, asset, amount, maxFeeLamports } =
      terms;
    check(
      typeof operationId === "string" &&
        /^[A-Za-z0-9_-]{1,128}$/.test(operationId),
      "Invalid operation ID.",
    );
    check(
      typeof binding === "string" && /^[0-9a-f]{64}$/.test(binding),
      "Invalid binding.",
    );
    check(policy.origins.includes(origin), "Origin outside budget policy.");
    // The caller supplies every destination and the aggregate transfer amount.
    if (target === "payees") distinct(terms.payees, allowedPayee);
    else allowedPayee(terms.payee);
    check(
      typeof asset === "string" && Object.hasOwn(policy.limits, asset),
      "Asset outside budget policy.",
    );
    const { perCall, daily } = policy.limits[asset];
    const value = units(amount);
    check(value <= units(perCall), "Per-call budget exceeded.");
    check(
      units(maxFeeLamports) <= units(policy.maxFeeLamports),
      "Fee ceiling exceeded.",
    );

    return transaction(() => {
      checkPolicy();
      // Use the local UTC day after acquiring the writer lock. Replay keys
      // survive midnight and are global across all assets and counterparties.
      const day = new Date(Date.now()).toISOString().slice(0, 10);
      const last = db
        .prepare("SELECT MAX(day) AS day FROM reservations")
        .get().day;
      check(last === null || day >= last, "Budget clock moved backwards.");
      const operation = digest(operationId);
      check(
        !db
          .prepare(
            "SELECT 1 FROM reservations WHERE operation = ? OR binding = ?",
          )
          .get(operation, binding),
        "Operation or binding already reserved.",
      );
      // SQLite SUM can overflow signed i64 or coerce text to floating point.
      const previous = db.prepare(
        "SELECT amount FROM reservations WHERE day = ? AND asset = ?",
      );
      let remaining = units(daily) - value;
      for (const row of previous.iterate(day, asset))
        remaining -= units(row.amount);
      check(remaining >= 0n, "Daily budget exceeded.");
      db.prepare("INSERT INTO reservations VALUES (?, ?, ?, ?, ?, ?)").run(
        operation,
        binding,
        day,
        asset,
        amount,
        maxFeeLamports,
      );
      return Object.freeze({
        state: "reserved",
        operationId,
        binding,
        asset,
        day,
        remaining: remaining.toString(),
      });
    });
  }

  return Object.freeze({ reserve, close });
}
