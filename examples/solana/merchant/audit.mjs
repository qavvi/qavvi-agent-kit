// Back-office reporting only. Read each order from the same trusted store
// used by handler.mjs. Never sign, submit, claim or recheck RPC here.
import { createHash } from "node:crypto";
import bs58 from "bs58";

const uncredited = new Set(["open", "pending", "expired", "reconcile"]);
const positive = (v) => Number.isSafeInteger(v) && v > 0;
const units = (s) =>
  typeof s === "string" && /^[1-9]\d{0,19}$/.test(s) && BigInt(s) <= 0xffffffffffffffffn;

function check(ok) {
  if (!ok) throw Error("Invalid audit record.");
}

function base58(value, length) {
  check(typeof value === "string" && value.length >= length && value.length <= length * 1.375);
  const bytes = bs58.decodeUnsafe(value);
  check(bytes?.length === length && bytes.some(Boolean) && bs58.encode(bytes) === value);
}

// Snapshot only plain data fields. Never invoke getters or report their values.
function fields(value, keys) {
  check(value && Object.getPrototypeOf(value) === Object.prototype);
  check(Reflect.ownKeys(value).length === keys.length);
  return Object.fromEntries(
    keys.map((key) => {
      const d = Object.getOwnPropertyDescriptor(value, key);
      check(d?.enumerable && Object.hasOwn(d, "value"));
      return [key, d.value];
    }),
  );
}

function slots({ firstSlot, lastSlot }) {
  check(
    positive(firstSlot) &&
      positive(lastSlot) &&
      lastSlot >= firstSlot &&
      lastSlot - firstSlot < 300,
  );
}

function snapshot(input) {
  const key =
    Object.getOwnPropertyDescriptor(input, "asset")?.value === "SOL" ? "lamports" : "amount";
  const limited = Object.hasOwn(input, "slotWindow");
  const { subject, ...order } = fields(input, [
    "subject",
    "id",
    "asset",
    "sender",
    "recipient",
    key,
    "maxFeeLamports",
    ...(limited ? ["slotWindow"] : []),
  ]);
  check(typeof subject === "string" && subject.length > 0 && subject.length <= 256);
  check(typeof order.id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(order.id));
  check(order.asset === "SOL" || order.asset === "USDC");
  check(units(order[key]) && units(order.maxFeeLamports));
  base58(order.sender, 32);
  base58(order.recipient, 32);
  check(order.sender !== order.recipient);
  if (limited) {
    order.slotWindow = Object.freeze(fields(order.slotWindow, ["firstSlot", "lastSlot"]));
    slots(order.slotWindow);
  }
  // Same per-customer namespace as the authenticated merchant handler.
  order.id = createHash("sha256")
    .update(JSON.stringify([subject, order.id]))
    .digest("hex");
  return { expected: Object.freeze(order), value: BigInt(order[key]) };
}

function validate(input, expected) {
  const paid = Object.getOwnPropertyDescriptor(input, "state")?.value === "paid";
  const row = fields(input, [
    "id",
    "asset",
    "termsMatched",
    "state",
    "firstSlot",
    "lastSlot",
    "signBy",
    "settleBy",
    ...(paid ? ["signature", "slot", "fee", "creditedAt"] : []),
  ]);
  check(row.termsMatched === true && row.id === expected.id && row.asset === expected.asset);
  slots(row);
  const window = expected.slotWindow;
  if (window) check(row.firstSlot >= window.firstSlot && row.lastSlot <= window.lastSlot);
  check(positive(row.signBy) && positive(row.settleBy) && row.settleBy - row.signBy === 240000);
  // The current stores use a 60-second reservation window. PostgreSQL
  // permits up to five seconds of skew between the two trusted clocks.
  const issuedAt = row.signBy - 60000;
  const latest = Date.now() + 5000;
  check(issuedAt > 0 && issuedAt <= latest);
  if (paid) {
    base58(row.signature, 64);
    check(positive(row.slot) && row.slot >= row.firstSlot && row.slot <= row.lastSlot);
    check(positive(row.fee) && BigInt(row.fee) <= BigInt(expected.maxFeeLamports));
    check(
      positive(row.creditedAt) &&
        row.creditedAt >= issuedAt &&
        row.creditedAt < row.settleBy &&
        row.creditedAt <= latest,
    );
  } else check(uncredited.has(row.state));
  return row;
}

function unique(seen, key, item, reason) {
  const first = seen.get(key);
  if (!first) return seen.set(key, item);
  first.issue = reason;
  item.issue = reason;
}

function failure(error) {
  // The current stores share this exact terms error. An unfamiliar error
  // withholds the same totals, without exposing driver output or stack traces.
  try {
    const message = Object.getOwnPropertyDescriptor(error, "message")?.value;
    if (message === "Stored payment terms do not match the order.") return "terms_mismatch";
  } catch {}
  return "unavailable";
}

function totals(items, asset) {
  let credited = 0n,
    outstanding = 0n,
    fees = 0n,
    paid = 0,
    unpaid = 0;
  for (const item of items) {
    if (item.expected.asset !== asset) continue;
    if (item.status.state === "paid") {
      paid++;
      credited += item.value;
      fees += BigInt(item.status.fee);
    } else {
      unpaid++;
      outstanding += item.value;
    }
  }
  return Object.freeze({
    unit: asset === "SOL" ? "lamports" : "micro-USDC",
    creditedOrders: paid,
    creditedUnits: String(credited),
    uncreditedOrders: unpaid,
    uncreditedUnits: String(outstanding),
    recordedFeesLamports: String(fees),
  });
}

export async function auditMerchantOrders({ store, orders }) {
  if (
    !Array.isArray(orders) ||
    orders.length < 1 ||
    orders.length > 1000 ||
    typeof store?.status !== "function"
  )
    throw Error("Provide a store and 1 to 1000 merchant orders.");
  const status = store.status.bind(store);
  const ids = new Map(),
    signatures = new Map();
  const items = Array.from({ length: orders.length }, (_, i) => {
    try {
      const item = snapshot(Object.getOwnPropertyDescriptor(orders, i)?.value);
      unique(ids, item.expected.id, item, "duplicate_order");
      return item;
    } catch {
      return { issue: "invalid_order" };
    }
  });
  // One read at a time. Never count the first occurrence of a duplicate.
  for (const item of items) {
    if (item.issue) continue;
    const { expected } = item;
    let row;
    try {
      row = await status(expected.id, expected);
    } catch (error) {
      item.issue = failure(error);
      continue;
    }
    if (row === undefined) {
      item.issue = "missing";
      continue;
    }
    try {
      item.status = validate(row, expected);
      if (item.status.state === "paid") {
        unique(signatures, item.status.signature, item, "duplicate_transaction");
      } else item.issue = item.status.state;
    } catch {
      item.issue = "invalid_status";
    }
  }
  const issues = items.flatMap(({ issue }, i) =>
    issue ? [Object.freeze({ row: i + 1, reason: issue })] : [],
  );
  const complete = issues.every(({ reason }) => uncredited.has(reason));
  return Object.freeze({
    orders: items.length,
    allCredited: issues.length === 0,
    authorizesCredit: false,
    totals: complete
      ? Object.freeze({ SOL: totals(items, "SOL"), USDC: totals(items, "USDC") })
      : null,
    issues: Object.freeze(issues),
  });
}
