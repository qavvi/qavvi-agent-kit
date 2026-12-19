import { paymentTerms } from "./payment-terms.js";
import { paymentTrust } from "./payment-trust.js";
import { verifyMainnetSettlement } from "./settlement.js";
import { amount, fields } from "./wire.js";

const required = [
  "review",
  "expectedMessage",
  "expectedSignature",
  "expectedChallenge",
  "sender",
  "recipient",
  "lamports",
  "maxFeeLamports",
];

// Every option comes from the merchant's checkout except the private review
// and the transaction ID. In particular, the review cannot choose the message,
// the hardware identity, the RPC endpoint or its own spending limit.
export async function verifyMainnetPayment(options) {
  const {
    review,
    expectedMessage,
    expectedSignature,
    expectedChallenge,
    sender,
    recipient,
    lamports,
    maxFeeLamports,
  } = fields(options, required);
  amount(maxFeeLamports);
  const { message, policy } = paymentTerms(
    expectedMessage,
    expectedChallenge,
    sender,
    recipient,
    lamports,
  );

  // Snapshot before any asynchronous verification. Comparing amounts alone
  // could let a newly reviewed historical transfer satisfy another checkout.
  const saved = structuredClone(review);
  const reviewed = fields(saved?.policy, Object.keys(policy));
  if (
    Object.keys(policy).some((key) => reviewed[key] !== policy[key]) ||
    saved.challenge !== expectedChallenge ||
    saved.message !== btoa(String.fromCharCode(...message))
  )
    throw Error("The reviewed payment does not match this checkout.");

  const { workerPin, verifyHardware } = paymentTrust();
  const result = await verifyMainnetSettlement({
    review: saved,
    expectedSignature,
    expectedChallenge,
    maxFeeLamports,
    workerPin,
    verifyHardware,
  });
  if (
    result.kind !== "sol-transfer" ||
    result.sender !== sender ||
    result.recipient !== recipient ||
    result.lamports !== lamports ||
    result.signature !== expectedSignature ||
    result.hardwareVerified !== true ||
    result.network !== "mainnet-beta"
  )
    throw Error("The finalized payment does not match this checkout.");
  return result;
}

// The application owns durable replay protection. Never retry a claim,
// including after a timeout where the database might already have committed.
export async function claimMainnetPayment(options) {
  const { claim, ...intent } = fields(options, [...required, "claim"]);
  if (typeof claim !== "function")
    throw Error("Expected an atomic payment claim callback.");
  const result = await verifyMainnetPayment(intent);
  const verified = Object.freeze({
    ...result,
    challenge: intent.expectedChallenge,
  });
  if ((await claim(verified)) !== true)
    throw Error("Payment claim was not confirmed.");
  return result;
}
