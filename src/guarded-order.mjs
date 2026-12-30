import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { copyEvidence } from "./capsules/public-envelope.js";
import { parseProjectJson } from "./project-json.mjs";
import { amount, fields } from "./capsules/wire.js";
import { binary } from "./capsules/finality-core.js";
import { verifyGuardedSale, verifyGuardedSaleV2 } from "./guarded-sale.mjs";
import {
  guardedPurchaseInput,
  reconcileGuardedSale,
  verifyGuardedSaleSettlement,
} from "./guarded-settlement.mjs";
import { inspectLaunchGuard, launchGuardProgram } from "./launch-guard.mjs";

const format = "qavvi.launch-guard.order.v1";
const exactFormat = "qavvi.launch-guard.order.v2";
const digest = (bytes) => bytesToHex(sha256(bytes));
const jsonDigest = (json) => digest(new TextEncoder().encode(json));
const encode = (bytes) => btoa(String.fromCharCode(...bytes));
function check(value) {
  if (!value)
    throw new Error("Guarded purchase did not match the pinned order.");
}

// Freeze a reviewed, signed purchase BEFORE taking a balance report.
// Exact bytes bind both signatures. The fee policy is local to this order.
export function prepareGuardedOrder(input) {
  const { purchase, expected } = guardedPurchaseInput(input, false);
  const { policy, condition, terms, wire, publicKeys, maxFeeLamports } =
    purchase;
  const typed = Object.hasOwn(purchase, "publicKeys");
  check(
    wire instanceof Uint8Array &&
      wire.buffer instanceof ArrayBuffer &&
      wire.length > 0 &&
      wire.length <= (typed ? 8192 : 1232),
  );
  const packet = new Uint8Array(wire);
  if (typed) verifyGuardedSaleV2(policy, condition, terms, publicKeys, packet);
  else verifyGuardedSale(policy, condition, terms, packet);
  const orderJson = JSON.stringify({
    format: expected === undefined ? format : exactFormat,
    version: typed ? 2 : "legacy",
    policy: { ...policy, publicKey: encode(policy.publicKey) },
    condition,
    terms,
    wireSha256: digest(packet),
    maxFeeLamports,
    ...(expected === undefined
      ? {}
      : { expectedFeeLamports: String(expected) }),
    ...(typed
      ? {
          publicKeys: {
            buyer: encode(publicKeys.buyer),
            seller: encode(publicKeys.seller),
          },
        }
      : {}),
  });
  return Object.freeze({ orderJson, orderSha256: jsonDigest(orderJson) });
}

// Only caller-owned order bytes and a pin from an independent record are
// trusted. A match is an accounting check, never approval to credit or retry.
function readOrder(input) {
  // Reject misplaced fee overrides. Only the saved order sets the fee policy.
  const { orderJson, orderSha256, record } = fields(input, [
    "orderJson",
    "orderSha256",
    "record",
  ]);
  check(
    typeof orderJson === "string" &&
      orderJson.length <= 16384 &&
      typeof orderSha256 === "string" &&
      jsonDigest(orderJson) === orderSha256,
  );
  const original = JSON.parse(orderJson);
  check(JSON.stringify(original) === orderJson);
  const typed = original.version === 2;
  const exact = original.format === exactFormat;
  const order = fields(original, [
    "format",
    "version",
    "policy",
    "condition",
    "terms",
    "wireSha256",
    "maxFeeLamports",
    ...(exact ? ["expectedFeeLamports"] : []),
    ...(typed ? ["publicKeys"] : []),
  ]);
  check(
    (exact || order.format === format) && (typed || order.version === "legacy"),
  );
  const policy = {
    ...order.policy,
    publicKey: binary(order.policy.publicKey, [1312]),
  };
  let publicKeys;
  if (typed) {
    const keys = fields(order.publicKeys, ["buyer", "seller"]);
    publicKeys = {
      buyer: binary(keys.buyer, [1312]),
      seller: binary(keys.seller, [1312]),
    };
  }
  // The packet comes from the untrusted record. Check its digest against
  // the signed packet pinned at order creation, then verify actual signatures.
  const data = Object.getOwnPropertyDescriptor(record, "transaction")?.value;
  check(Array.isArray(data));
  const encoded = Object.getOwnPropertyDescriptor(data, 0)?.value;
  check(
    typeof encoded === "string" &&
      encoded.length <= Math.ceil((typed ? 8192 : 1232) / 3) * 4,
  );
  const wire = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  check(digest(wire) === order.wireSha256);
  return {
    policy,
    condition: order.condition,
    terms: order.terms,
    wire,
    record,
    maxFeeLamports: order.maxFeeLamports,
    ...(exact ? { expectedFeeLamports: order.expectedFeeLamports } : {}),
    ...(typed ? { publicKeys } : {}),
  };
}

export function verifyGuardedOrderReport(input) {
  return verifyGuardedSaleSettlement(readOrder(input));
}

// Require a separate operator pin for the capture and the program build.
// A hash embedded in an observation cannot establish what ran in the bank.
function snapshotCheck(ok) {
  if (!ok) throw Error("Guarded purchase snapshot mismatch.");
}

function account(raw, lamports) {
  const {
    data,
    lamports: balance,
    ...info
  } = fields(raw, ["address", "owner", "executable", "lamports", "data"]);
  snapshotCheck(amount(balance) === lamports.get(info.address));
  // The entire file is bounded. inspectLaunchGuard enforces the precise
  // binary layout for each account, including permitted mint extensions.
  snapshotCheck(typeof data === "string");
  const decoded = atob(data);
  snapshotCheck(btoa(decoded) === data);
  return { ...info, data: Uint8Array.from(decoded, (c) => c.charCodeAt(0)) };
}

export function verifyGuardedOrderSnapshot(input) {
  const { snapshotJson, snapshotSha256, programSha256, ...purchase } = fields(
    input,
    [
      "orderJson",
      "orderSha256",
      "record",
      "snapshotJson",
      "snapshotSha256",
      "programSha256",
    ],
  );
  snapshotCheck(
    typeof snapshotJson === "string" &&
      snapshotJson.length <= 65536 &&
      jsonDigest(snapshotJson) === snapshotSha256 &&
      typeof programSha256 === "string" &&
      /^[0-9a-f]{64}$/.test(programSha256),
  );
  const parsed = JSON.parse(snapshotJson);
  snapshotCheck(JSON.stringify(parsed) === snapshotJson);
  const snap = fields(parsed, [
    "format",
    "wireSha256",
    "program",
    "programSha256",
    "slot",
    "now",
    "guard",
    "mint",
    "vault",
  ]);
  const order = readOrder(purchase);
  snapshotCheck(
    snap.format === "qavvi.launch-guard.snapshot.v1" &&
      snap.wireSha256 === digest(order.wire) &&
      snap.program === launchGuardProgram &&
      snap.programSha256 === programSha256,
  );
  const { report, lamports, tokenTotal, blockTime } =
    reconcileGuardedSale(order);
  const { slot, now } = snap;
  snapshotCheck(
    slot === report.slot &&
      (blockTime === null || blockTime === now || blockTime === String(now)),
  );
  const mint = account(snap.mint, lamports);
  const state = inspectLaunchGuard(order.policy, order.condition, {
    guard: account(snap.guard, lamports),
    mint,
    vault: account(snap.vault, lamports),
    now,
    slot,
  });
  // The seller, buyer and vault are distinct. Their conserved raw units
  // cannot exceed the captured supply, even if all reported deltas match.
  snapshotCheck(
    state.balance === report.vaultBalance &&
      mint.data[44] === report.decimals &&
      tokenTotal <= new DataView(mint.data.buffer).getBigUint64(36, true),
  );
  return Object.freeze({
    ...report,
    snapshotMatched: true,
    reportedBlockTimeStatus: blockTime === null ? "unavailable" : "matched",
    programExecutionVerified: false,
    programSha256,
    snapshotSha256,
    now,
    nonce: state.nonce,
    pendingAmount: state.pendingAmount,
    executeAfter: state.executeAfter,
    locked: state.locked,
    horizonEnd: state.horizonEnd,
  });
}

// Only the original result bytes retain duplicate fields and the exact number
// spellings. Hash and decode the same private copy, including any whitespace.
const resultLimit = 131072;
function verifyOrderBytes(input, verify) {
  try {
    const pinned = Object.hasOwn(input, "resultSha256");
    const timed = "requireBlockTime" in input;
    if (timed) check(pinned && verify === verifyGuardedOrderSnapshot);
    const { resultBytes, resultSha256: expected, requireBlockTime, ...order } = fields(input, [
      "orderJson",
      "orderSha256",
      "resultBytes",
      ...(pinned ? ["resultSha256"] : []),
      ...(timed ? ["requireBlockTime"] : []),
      ...(verify === verifyGuardedOrderSnapshot
        ? ["snapshotJson", "snapshotSha256", "programSha256"]
        : []),
    ]);
    if (timed) check(requireBlockTime === true);
    const bytes = copyEvidence(resultBytes, resultLimit);
    const resultSha256 = digest(bytes);
    check(!pinned || expected === resultSha256);
    const record = parseProjectJson(bytes, resultLimit);
    const report = verify({ ...order, record });
    // Only the snapshot verifier compares the approved report with the bank clock.
    if (timed) check(report.reportedBlockTimeStatus === "matched");
    return Object.freeze({
      ...report,
      resultSha256,
      ...(pinned && { resultDigestChecked: true }),
      ...(timed && { blockTimeRequired: true }),
    });
  } catch (error) {
    // SyntaxError from the JSON parser can contain private report text.
    if (error instanceof SyntaxError)
      throw new SyntaxError("Invalid guarded purchase JSON.");
    throw new Error("Guarded purchase evidence mismatch.");
  }
}

export function verifyGuardedOrderReportBytes(input) {
  return verifyOrderBytes(input, verifyGuardedOrderReport);
}

export function verifyGuardedOrderSnapshotBytes(input) {
  return verifyOrderBytes(input, verifyGuardedOrderSnapshot);
}
