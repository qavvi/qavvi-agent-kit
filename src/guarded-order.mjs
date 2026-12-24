import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { amount, fields } from "./capsules/wire.js";
import { binary } from "./capsules/finality-core.js";
import { verifyGuardedSale, verifyGuardedSaleV2 } from "./guarded-sale.mjs";
import { verifyGuardedSaleSettlement } from "./guarded-settlement.mjs";

const format = "qavvi.launch-guard.order.v1";
const digest = (bytes) => bytesToHex(sha256(bytes));
const orderId = (json) => digest(new TextEncoder().encode(json));
const encode = (bytes) => btoa(String.fromCharCode(...bytes));
function check(value) {
  if (!value)
    throw new Error("Guarded purchase did not match the pinned order.");
}

// Freeze a reviewed, signed purchase BEFORE taking a balance report.
// Exact bytes bind both signatures. The fee ceiling is a separate local policy.
export function prepareGuardedOrder(input) {
  const typed = Object.hasOwn(input, "publicKeys");
  const { policy, condition, terms, wire, publicKeys, maxFeeLamports } = fields(
    input,
    [
      "policy",
      "condition",
      "terms",
      "wire",
      "maxFeeLamports",
      ...(typed ? ["publicKeys"] : []),
    ],
  );
  if (maxFeeLamports !== "0") amount(maxFeeLamports);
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
    format,
    version: typed ? 2 : "legacy",
    policy: { ...policy, publicKey: encode(policy.publicKey) },
    condition,
    terms,
    wireSha256: digest(packet),
    maxFeeLamports,
    ...(typed
      ? {
          publicKeys: {
            buyer: encode(publicKeys.buyer),
            seller: encode(publicKeys.seller),
          },
        }
      : {}),
  });
  return Object.freeze({ orderJson, orderSha256: orderId(orderJson) });
}

// Only caller-owned order bytes and a pin from an independent record are
// trusted. A match is an accounting check, never approval to credit or retry.
export function verifyGuardedOrderReport({ orderJson, orderSha256, record }) {
  check(
    typeof orderJson === "string" &&
      orderJson.length <= 16384 &&
      typeof orderSha256 === "string" &&
      orderId(orderJson) === orderSha256,
  );
  const original = JSON.parse(orderJson);
  check(JSON.stringify(original) === orderJson);
  const typed = original.version === 2;
  const order = fields(original, [
    "format",
    "version",
    "policy",
    "condition",
    "terms",
    "wireSha256",
    "maxFeeLamports",
    ...(typed ? ["publicKeys"] : []),
  ]);
  check(order.format === format && (typed || order.version === "legacy"));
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
  return verifyGuardedSaleSettlement({
    policy,
    condition: order.condition,
    terms: order.terms,
    wire,
    record,
    maxFeeLamports: order.maxFeeLamports,
    ...(typed ? { publicKeys } : {}),
  });
}
