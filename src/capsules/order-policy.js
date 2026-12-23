// One set of order terms and settlement rules for both storage adapters.
// No database access here. Adapters read again after RPC and serialize writes.
import { createHash, randomBytes } from "node:crypto";
import {
  mainnetBlockhash,
  mainnetGenesis,
  mainnetSettlementRpc,
} from "./devnet-rpc.js";
import { verifyMainnetPayment } from "./payment-settlement.js";
import { createSettlementWitness } from "./settlement-witness.js";
import { wallet } from "./payment-terms.js";
import { createTransferMessage } from "./transfer.js";
import { createMainnetUsdcPayment, usdcMint } from "./usdc.js";
import { verifyMainnetUsdcPayment } from "./usdc-settlement.js";
import { amount as units, fields } from "./wire.js";

const windowSlots = 300;
const signLifetime = 60_000;
const settleLifetime = 300_000;

function check(ok, message = "Invalid payment order.") {
  if (!ok) throw Error(message);
}

// Configure the second reader once, before opening a file or obtaining a
// database connection. A missing property opts out. A broken config never does.
function storeConfig(options, required) {
  const enabled = Object.hasOwn(options ?? {}, "settlementWitness");
  const values = fields(options, enabled ? [...required, "settlementWitness"] : required);
  return {
    ...values,
    witness: enabled ? createSettlementWitness(values.settlementWitness) : undefined,
  };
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

function state(row, now) {
  if (row.signature !== null) return "paid";
  if (row.consumed_at !== null)
    return now < row.settle_by ? "pending" : "reconcile";
  return now < row.sign_by ? "open" : "expired";
}

// An authenticated browser can compare its archive before sharing anything.
// The random challenge keeps even identical transfers on separate orders
// distinct. Never return the challenge, message or review in a status read.
function recoveryDigest(row) {
  return createHash("sha256")
    .update(JSON.stringify([
      "qavvi-order-recovery-v1",
      row.digest,
      Buffer.from(row.message).toString("base64"),
      row.max_fee,
      row.review_expires,
      row.sign_by,
      row.settle_by,
      row.first_slot,
      row.last_slot,
    ]))
    .digest("hex");
}

function statusOf(row, now, expected, mode) {
  // A durable receipt is only relevant if the application's current order
  // still has the original terms. Never use a changed ID to bypass this.
  if (expected) {
    const { id, asset, sender, recipient, value, maxFeeLamports, slots } =
      expected;
    check(
      row.id === id &&
        row.asset === asset &&
        row.sender === sender &&
        row.recipient === recipient &&
        row.units === value &&
        row.max_fee === maxFeeLamports &&
        (!slots ||
          (row.first_slot >= slots.firstSlot &&
            row.last_slot <= slots.lastSlot)),
      "Stored payment terms do not match the order.",
    );
  }
  return Object.freeze({
    id: row.id,
    asset: row.asset,
    state: state(row, now),
    ...(expected && { termsMatched: true }),
    ...(mode === "recovery" && expected && row.consumed_at !== null && row.signature === null && {
      recoveryDigest: recoveryDigest(row),
    }),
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

async function prepareOrder({
  id,
  asset,
  sender,
  recipient,
  value,
  maxFeeLamports,
  slots,
}) {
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

  const order = Object.freeze({
    id,
    asset,
    payment: Object.freeze({ ...transfer, message, challenge }),
    maxFeeLamports,
    firstSlot,
    lastSlot,
    signBy,
    settleBy,
  });
  return {
    order,
    issued,
    values: [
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
    ],
  };
}

function checkCreated(issued, signBy, now) {
  check(
    now >= issued && now < signBy,
    "Payment order expired during creation.",
  );
}

function reservation(input) {
  const { id, challenge, expiresAt } = fields(input, [
    "id",
    "challenge",
    "expiresAt",
  ]);
  orderId(id);
  const hash = digest(challenge);
  check(Number.isSafeInteger(expiresAt), "Invalid review deadline.");

  return { id, hash, expiresAt };
}

function signingDeadline(row, hash, expiresAt, now) {
  if (
    !row ||
    row.digest !== hash ||
    now < row.issued_at ||
    state(row, now) !== "open" ||
    expiresAt <= now ||
    expiresAt > now + 90_000
  )
    return 0;

  return Math.min(row.sign_by, expiresAt);
}

function checkConsumed(row, now, pendingOnly) {
  check(
    row &&
      row.consumed_at !== null &&
      row.consumed_at >= row.issued_at &&
      row.consumed_at < row.sign_by &&
      now >= row.consumed_at,
    "No pending payment for this order.",
  );

  if (pendingOnly)
    check(state(row, now) === "pending", "No pending payment for this order.");
  return row;
}

function snapshotEvidence(input) {
  const { id, review, signature } = fields(input, [
    "id",
    "review",
    "signature",
  ]);
  orderId(id);

  return { id, saved: structuredClone(review), signature };
}

async function verifyOrderPayment(row, { saved, signature }, witness) {
  // Only the digest is stored. Verify the disclosed challenge against the
  // original commitment before looking up final settlement.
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
  const input = {
    review: saved,
    expectedSignature: signature,
    expectedMessage: row.message,
    expectedChallenge: challenge,
    sender: row.sender,
    recipient: row.recipient,
    maxFeeLamports: row.max_fee,
    ...(sol ? { lamports: row.units } : { amount: row.units }),
  };
  const payment = await verify(input);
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

  // A second source can veto a credit, never establish one. No database
  // lock is held here. Both adapters re-read the row after this check.
  if (witness) {
    const observed = await witness({
      asset: row.asset,
      payment: input,
      verified: payment,
    });
    if (observed.state !== "matched") {
      const unavailable = observed.state === "secondary_unavailable";
      const error = Error(unavailable
        ? "Second payment record unavailable. Check the original payment."
        : "Payment records disagree. Check the original payment.");
      error.code = unavailable
        ? "QAVVI_SETTLEMENT_UNAVAILABLE"
        : "QAVVI_SETTLEMENT_DISAGREEMENT";
      throw error;
    }
  }
  return payment;
}

// Only a matching credit can be appended during the verification read.
function checkSnapshot(row, payment, latest, existing) {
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

export {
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
};
