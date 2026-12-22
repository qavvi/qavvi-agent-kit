import { paymentTrust } from "./payment-trust.js";
import { verifyMainnetSettlement } from "./settlement.js";
import { usdcTerms } from "./usdc-terms.js";
import { amount as units, fields } from "./wire.js";

const required = [
  "review",
  "expectedMessage",
  "expectedSignature",
  "expectedChallenge",
  "sender",
  "recipient",
  "amount",
  "maxFeeLamports",
];

// Bind the review to the exact order issued by the merchant. Never derive
// expected terms, the worker identity or the RPC endpoint from the payer.
export async function verifyMainnetUsdcPayment(options) {
  const {
    review,
    expectedMessage,
    expectedSignature,
    expectedChallenge,
    sender,
    recipient,
    amount,
    maxFeeLamports,
  } = fields(options, required);
  units(maxFeeLamports);
  const { message, policy, transfer } = usdcTerms(
    expectedMessage,
    expectedChallenge,
    sender,
    recipient,
    amount,
  );
  const saved = structuredClone(review);
  const names = Object.keys(policy);
  const reviewed = fields(saved?.policy, names);
  if (
    saved.challenge !== expectedChallenge ||
    saved.message !== btoa(String.fromCharCode(...message)) ||
    names.some((name) => reviewed[name] !== policy[name])
  )
    throw Error("The reviewed USDC payment does not match this checkout.");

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
    result.network !== "mainnet-beta" ||
    result.hardwareVerified !== true ||
    result.signature !== expectedSignature ||
    result.kind !== "spl-transfer" ||
    result.sender !== sender ||
    result.recipient !== recipient ||
    result.source !== transfer.source ||
    result.destination !== transfer.destination ||
    result.mint !== policy.mint ||
    result.decimals !== policy.decimals ||
    result.amount !== amount
  )
    throw Error("The finalized USDC payment does not match this checkout.");
  return result;
}

// Claim at most once per invocation. The application's durable transaction
// enforces exclusivity across sessions, orders and concurrent invocations.
export async function claimMainnetUsdcPayment(options) {
  const { claim, ...intent } = fields(options, [...required, "claim"]);
  if (typeof claim !== "function")
    throw Error("Expected an atomic USDC payment claim callback.");
  const result = await verifyMainnetUsdcPayment(intent);
  const verified = Object.freeze({
    ...result,
    challenge: intent.expectedChallenge,
  });
  if ((await claim(verified)) !== true)
    throw Error("USDC payment claim was not confirmed.");
  return result;
}
