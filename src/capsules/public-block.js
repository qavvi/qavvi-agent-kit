import bs58 from "bs58";
import { mainnetBlockRpc } from "./devnet-rpc.js";
import { decodeSignature } from "./public-transfer.js";
import { checkResult } from "./readiness-archive.js";
import { address } from "./wire.js";

export function checkPublicStatus(signature, result, slot) {
  const context = result?.context?.slot;
  const statuses = result?.value;
  const status =
    Array.isArray(statuses) && statuses.length === 1 && statuses[0];
  if (
    !Number.isSafeInteger(context) ||
    context < slot ||
    Object.hasOwn(result, "error") ||
    status?.slot !== slot ||
    status.confirmationStatus !== "finalized" ||
    status.confirmations !== null ||
    status.err !== null ||
    Object.hasOwn(status, "error") ||
    (Object.hasOwn(status, "status") &&
      (status.status?.Ok !== null || Object.keys(status.status).length !== 1))
  )
    throw Error(
      "Could not corroborate a successful finalized transaction in this slot.",
    );
  checkResult(result, signature);
  checkResult(status, signature);
}

// Account for each position in the block, but only the target signature is
// cryptographically verified against its message by the transfer verifier.
function validEntry(value) {
  if (typeof value !== "string" || value.length < 64 || value.length > 88)
    return false;
  const bytes = bs58.decodeUnsafe(value);
  return (
    bytes?.length === 64 && bytes.some(Boolean) && bs58.encode(bytes) === value
  );
}

// All three responses come from one RPC. Consistency across them corroborates
// the reported position, without independently proving consensus finality.
export async function readPublicBlockRecord(signature, slot, transactionIndex) {
  decodeSignature(signature);
  if (
    !Number.isSafeInteger(slot) ||
    slot <= 0 ||
    (transactionIndex !== undefined &&
      (!Number.isSafeInteger(transactionIndex) || transactionIndex < 0))
  )
    throw Error("Invalid Solana transaction position.");

  // Older nodes ignore commitment and minContextSlot. Always check the reply.
  const result = await mainnetBlockRpc("getSignatureStatuses", [
    [signature],
    {
      searchTransactionHistory: true,
      commitment: "finalized",
      minContextSlot: slot,
    },
  ]);
  checkPublicStatus(signature, result, slot);
  const block = await mainnetBlockRpc("getBlock", [
    slot,
    {
      commitment: "finalized",
      transactionDetails: "signatures",
      maxSupportedTransactionVersion: 0,
      rewards: false,
    },
  ]);
  const position = checkPublicBlock(signature, slot, transactionIndex, block);
  return { position, status: result, block };
}

export async function readPublicBlock(signature, slot, transactionIndex) {
  return (await readPublicBlockRecord(signature, slot, transactionIndex)).position;
}

export function checkPublicBlock(signature, slot, transactionIndex, block) {
  const signatures = block?.signatures;
  const index = Array.isArray(signatures) ? signatures.indexOf(signature) : -1;
  if (
    index < 0 ||
    Object.hasOwn(block, "error") ||
    Object.hasOwn(block, "transactions") ||
    (Object.hasOwn(block, "slot") && block.slot !== slot) ||
    (transactionIndex !== undefined && index !== transactionIndex) ||
    new Set(signatures).size !== signatures.length ||
    !signatures.every(validEntry)
  )
    throw Error(
      "The finalized block does not corroborate the transaction position.",
    );
  checkResult(block, signature);
  return Object.freeze({
    blockhash: address(block.blockhash),
    transactionIndex: index,
  });
}
