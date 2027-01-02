// Offline comparison only. Both signatures cover the message, not its RPC
// metadata. An unchanged vault amount cannot establish custody or a horizon.
import { checkedTransactionIndex } from "./capsules/readiness-archive.js";
import { inspectReadiness } from "./capsules/readiness-inspect.js";
import { amount, fields } from "./capsules/wire.js";
import { verifyGuardedSale, verifyGuardedSaleV2 } from "./guarded-sale.mjs";

const invalid = "Invalid guarded sale execution record.";
const tokenError = "Unexpected guarded sale token balance or authority.";

function check(ok, reason = invalid) {
  if (!ok) throw Error(reason);
}

// Accept ordinary JSON data, with no getters or unexpected fields supplying
// conflicting results. Reject sparse lists even when every present row fits.
function object(input, required, optional = []) {
  try {
    return fields(input, [
      ...required,
      ...optional.filter((name) => Object.hasOwn(input, name)),
    ]);
  } catch {
    throw Error(invalid);
  }
}

function list(value, count) {
  check(
    Array.isArray(value) &&
      value.length === count &&
      Reflect.ownKeys(value).length === count + 1,
  );
  return Array.from({ length: count }, (_, index) => {
    const item = Object.getOwnPropertyDescriptor(value, index);
    check(item?.enumerable && Object.hasOwn(item, "value"));
    return item.value;
  });
}

// Raw token amounts are strings. RPC lamports and slots may also be safe
// JSON integers. A lossless archive can preserve larger u64s as strings.
function units(value) {
  return value === "0" ? 0n : amount(value);
}

function unsigned(value) {
  if (typeof value === "string") return units(value);
  check(Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));
  return BigInt(value);
}

function inspectRecord(record, tx, encoded, condition) {
  const result = object(
    record,
    ["slot", "version", "transaction", "meta"],
    [
      "blockTime",
      "transactionIndex",
      "signature",
      "transactionId",
      "accountKeys",
    ],
  );
  // The reported position is unsigned. Neither a snapshot nor a signature
  // establishes a transaction's place within the slot.
  const transactionIndex = checkedTransactionIndex(result, false);
  const slot = unsigned(result.slot);
  check(
    slot > 0n && slot >= condition.slot && slot <= condition.validUntilSlot,
    "Reported slot outside the guarded sale window.",
  );
  const [packet, encoding] = list(result.transaction, 2);
  check(
    result.version === tx.version &&
      packet === encoded &&
      encoding === "base64" &&
      (!Object.hasOwn(result, "signature") ||
        result.signature === tx.transactionId) &&
      (!Object.hasOwn(result, "transactionId") ||
        result.transactionId === tx.transactionId),
    "Reported transaction differs from the signed guarded sale.",
  );
  const meta = object(
    result.meta,
    [
      "err",
      "fee",
      "preBalances",
      "postBalances",
      "preTokenBalances",
      "postTokenBalances",
      "innerInstructions",
    ],
    [
      "status",
      "loadedAddresses",
      "rewards",
      "logMessages",
      "returnData",
      "computeUnitsConsumed",
      "costUnits",
      "accountKeys",
    ],
  );
  check(
    meta.err === null &&
      (!Object.hasOwn(meta, "status") ||
        object(meta.status, ["Ok"]).Ok === null),
    "Guarded sale execution did not report success.",
  );
  // This profile uses only static accounts and three top-level instructions.
  // No inner call, reward, or lookup may change the accounting.
  list(meta.innerInstructions, 0);
  if (meta.rewards !== null && Object.hasOwn(meta, "rewards"))
    list(meta.rewards, 0);
  check(!Object.hasOwn(meta, "returnData") || meta.returnData === null);
  if (Object.hasOwn(meta, "loadedAddresses")) {
    const loaded = object(meta.loadedAddresses, ["writable", "readonly"]);
    list(loaded.writable, 0);
    list(loaded.readonly, 0);
  }
  if (Object.hasOwn(meta, "computeUnitsConsumed")) {
    const used = unsigned(meta.computeUnitsConsumed);
    check(used > 0n && (!tx.config || used <= tx.config.computeUnitLimit));
  }
  if (Object.hasOwn(meta, "costUnits")) unsigned(meta.costUnits);
  for (const entry of [result, meta]) {
    if (!Object.hasOwn(entry, "accountKeys")) continue;
    const keys = list(entry.accountKeys, tx.accountKeys.length);
    check(
      keys.every((key, i) => key === tx.accountKeys[i]),
      "Unexpected account keys.",
    );
  }
  // A missing time must stay unavailable even if a host defines a default.
  const blockTime = Object.hasOwn(result, "blockTime") ? result.blockTime : null;
  return {
    slot: Number(slot),
    transactionIndex,
    meta,
    blockTime: blockTime ?? null,
  };
}

// Approval and replay must parse the same policy. A present but invalid quote
// cannot turn an exact check into a ceiling-only check.
export function guardedPurchaseInput(input, withRecord) {
  const purchase = fields(input, [
    "policy",
    "condition",
    "terms",
    "wire",
    "maxFeeLamports",
    ...(withRecord ? ["record"] : []),
    ...(Object.hasOwn(input, "publicKeys") ? ["publicKeys"] : []),
    ...(Object.hasOwn(input, "expectedFeeLamports")
      ? ["expectedFeeLamports"]
      : []),
  ]);
  const limit = units(purchase.maxFeeLamports);
  const expected = Object.hasOwn(purchase, "expectedFeeLamports")
    ? amount(purchase.expectedFeeLamports)
    : undefined;
  check(
    expected === undefined || expected <= limit,
    "Expected fee exceeds buyer limit.",
  );
  return { purchase, limit, expected };
}

function checkLamports(meta, keys, sale, limit, expected) {
  const fee = unsigned(meta.fee);
  // A zero limit explicitly selects a fee-free instruction rehearsal.
  check(
    fee <= limit && (fee > 0n || limit === 0n),
    "Reported guarded sale fee outside buyer limit.",
  );
  check(
    expected === undefined || fee === expected,
    "Reported fee differs from the approved fee.",
  );
  const before = list(meta.preBalances, keys.length).map(unsigned);
  const after = list(meta.postBalances, keys.length).map(unsigned);
  const payment = BigInt(sale.lamports);
  const debit = payment + fee;
  const existing = new Set([
    sale.guard,
    sale.mint,
    sale.vault,
    sale.source,
    sale.destination,
  ]);
  keys.forEach((key, i) => {
    const delta =
      key === sale.buyer ? -debit : key === sale.seller ? payment : 0n;
    check(
      after[i] - before[i] === delta && (!existing.has(key) || before[i] > 0n),
      "Balances disagree with the guarded SOL payment or buyer fee.",
    );
  });
  // These three read-only accounts must also match any pinned bank capture.
  const lamports = new Map(
    [sale.guard, sale.mint, sale.vault].map((key) => [
      key,
      before[keys.indexOf(key)],
    ]),
  );
  return {
    lamports,
    payment: {
      feeLamports: String(fee),
      buyerDebitLamports: String(debit),
      ...(expected === undefined ? {} : { exactFeeMatched: true }),
    },
  };
}

function checkTokens(meta, keys, sale) {
  const { source, destination, vault, seller, buyer, guard } = sale;
  const owners = new Map([
    [source, seller],
    [destination, buyer],
    [vault, guard],
  ]);
  function read(rows) {
    const balances = new Map();
    let total = 0n;
    for (const item of list(rows, owners.size)) {
      const row = object(item, [
        "accountIndex",
        "owner",
        "mint",
        "programId",
        "uiTokenAmount",
      ]);
      const index = row.accountIndex;
      check(
        Number.isInteger(index) && index >= 0 && index < keys.length,
        tokenError,
      );
      const key = keys[index];
      // UI quantities may be rounded. Compare only raw units and precision.
      const raw = object(
        row.uiTokenAmount,
        ["amount", "decimals"],
        ["uiAmount", "uiAmountString"],
      );
      check(
        owners.has(key) &&
          !balances.has(key) &&
          row.owner === owners.get(key) &&
          row.mint === sale.mint &&
          row.programId === sale.tokenProgram &&
          Object.is(raw.decimals, sale.decimals),
        tokenError,
      );
      const balance = units(raw.amount);
      total += balance;
      balances.set(key, balance);
    }
    // All three accounts hold a single mint with a u64 supply.
    check(total <= 0xffff_ffff_ffff_ffffn, tokenError);
    return { balances, total };
  }
  const { balances: before, total } = read(meta.preTokenBalances);
  const { balances: after } = read(meta.postTokenBalances);
  const delta = (key) => after.get(key) - before.get(key);
  const delivery = BigInt(sale.amount);
  check(
    delta(source) === -delivery && delta(destination) === delivery,
    "Token delivery differs from the guarded sale.",
  );
  check(
    delta(vault) === 0n && before.get(vault) >= BigInt(sale.minLocked),
    "Reported vault balance changed or fell below the buyer floor.",
  );
  return { vaultBalance: String(before.get(vault)), tokenTotal: total };
}

export function verifyGuardedSaleSettlement(input) {
  return reconcileGuardedSale(input).report;
}

// Internal to the SDK. Reuse the validated values rather than reading
// untrusted record fields a second time for the bank snapshot comparison.
export function reconcileGuardedSale(input) {
  const { purchase, limit, expected } = guardedPurchaseInput(input, true);
  const { policy, condition, terms, wire, record, publicKeys } = purchase;
  const typed = Object.hasOwn(purchase, "publicKeys");
  check(
    wire instanceof Uint8Array &&
      wire.buffer instanceof ArrayBuffer &&
      wire.length > 0 &&
      wire.length <= (typed ? 8192 : 1232),
    "Expected signed guarded sale bytes.",
  );
  const bytes = new Uint8Array(wire);
  if (typed) verifyGuardedSaleV2(policy, condition, terms, publicKeys, bytes);
  else verifyGuardedSale(policy, condition, terms, bytes);

  // The sale verifier rebuilt every instruction and ATA from trusted terms.
  // Read indices from that exact wire. The two writable ATAs are sorted by
  // address, so their order can change across mints and signer schemes.
  const tx = inspectReadiness(bytes);
  const keys = tx.accountKeys;
  const [assertion, , transfer] = tx.instructions;
  const [guard, mint, vault, buyer, seller, source, destination] =
    assertion.accountIndices.map((i) => keys[i]);
  const sale = {
    buyer,
    seller,
    source,
    destination,
    guard,
    mint,
    vault,
    tokenProgram: transfer.programId,
    amount: terms.amount,
    decimals: terms.decimals,
    lamports: terms.lamports,
    minLocked: condition.minLocked,
  };
  const encoded = btoa(String.fromCharCode(...bytes));
  const { slot, transactionIndex, meta, blockTime } = inspectRecord(
    record,
    tx,
    encoded,
    condition,
  );
  const { payment, lamports } = checkLamports(
    meta,
    keys,
    sale,
    limit,
    expected,
  );
  const { vaultBalance, tokenTotal } = checkTokens(meta, keys, sale);
  const report = Object.freeze({
    evidence: "reported-balances",
    signaturesChecked: true,
    balancesMatched: true,
    executionVerified: false,
    finalityVerified: false,
    custodyVerified: false,
    version: tx.version,
    transactionId: tx.transactionId,
    slot,
    ...(transactionIndex === undefined ? {} : { transactionIndex }),
    ...sale,
    ...payment,
    vaultBalance,
  });
  return { report, blockTime, lamports, tokenTotal };
}
