import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { mainnetGenesis } from "./devnet-rpc.js";
import { reviewTransfer } from "./transfer.js";
import { address, amount, fields } from "./wire.js";

export function wallet(value) {
  const bytes = bs58.decode(address(value));
  try {
    const point = ed25519.Point.fromBytes(bytes);
    if (!point.isSmallOrder() && point.isTorsionFree()) return value;
  } catch {
    // Malformed, non-canonical or off-curve encoding.
  }
  throw Error("Expected ordinary Ed25519 wallet addresses.");
}

// Public SOL archives support ordinary single-signer v0 payments. Copy the
// exact order once, before a caller can mutate it during an async audit.
export function publicSolOrder(terms) {
  const order = fields(terms, ["sender", "recipient", "lamports"]);
  wallet(order.sender);
  wallet(order.recipient);
  if (order.sender === order.recipient) throw Error("Expected distinct SOL wallets.");
  amount(order.lamports);
  return Object.freeze(order);
}

// The caller defines the invoice period in Solana slots, including both endpoints.
export function publicPaymentSlotWindow(value) {
  const bounds = fields(value, ["firstSlot", "lastSlot"]);
  const { firstSlot, lastSlot } = bounds;
  if (!Number.isSafeInteger(firstSlot) || !Number.isSafeInteger(lastSlot) ||
      firstSlot < 1 || lastSlot < firstSlot)
    throw Error("Expected an inclusive range of positive Solana slots.");
  return Object.freeze(bounds);
}

// Both sides compare independently supplied terms with the same canonical v0 layout.
// Snapshot the caller's bytes before any asynchronous hardware or RPC operation.
export function paymentTerms(input, challenge, sender, recipient, lamports) {
  if (typeof challenge !== "string" || !/^[0-9a-f]{64}$/.test(challenge))
    throw Error("Expected a 32-byte lowercase hex payment challenge.");
  if (!(input instanceof Uint8Array) || input.length !== 152)
    throw Error("Expected an unsigned v0 SOL payment message.");
  const message = new Uint8Array(input);
  amount(lamports);
  const policy = Object.freeze({
    genesisHash: mainnetGenesis,
    sender: wallet(sender),
    recipient: wallet(recipient),
    maxLamports: lamports,
  });
  const transfer = reviewTransfer(message, policy);
  if (transfer.format !== "v0" || transfer.lamports !== lamports)
    throw Error("Payment message does not match the exact SOL amount.");
  return { message, policy, transfer };
}
