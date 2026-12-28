import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { mainnetGenesis, mainnetSettlementRpc } from "./devnet-rpc.js";
import { wallet } from "./payment-terms.js";
import { checkFinalizedRecord } from "./settlement-record.js";
import { reviewTransfer } from "./transfer.js";

const baseFee = 5000;

function requireValue(ok, reason = "Invalid public SOL transfer record.") {
  if (!ok) throw Error(reason);
}

// Do not disclose malformed input to the RPC, even for a historical read.
export function decodeSignature(signature) {
  const invalid = "Expected one canonical Solana transaction signature.";
  requireValue(
    typeof signature === "string" &&
      signature.length >= 64 &&
      signature.length <= 88,
    invalid,
  );
  const bytes = bs58.decodeUnsafe(signature);
  requireValue(
    bytes?.length === 64 && bs58.encode(bytes) === signature,
    invalid,
  );
  try {
    const R = ed25519.Point.fromBytes(bytes.subarray(0, 32));
    const field = ed25519.Point.Fn;
    if (
      !R.isSmallOrder() &&
      R.isTorsionFree() &&
      field.isValid(field.fromBytes(bytes.subarray(32)))
    )
      return bytes;
  } catch {
    // Normalize invalid point and scalar errors.
  }
  throw Error(invalid);
}

function empty(value) {
  return value == null || (Array.isArray(value) && value.length === 0);
}

// An RPC observation can be replayed locally. The signature authenticates the
// message, not the reported slot, transaction index, execution or finality.
export function checkPublicTransfer(signature, record) {
  const expected = decodeSignature(signature);
  const { transaction, meta, transactionIndex } = record ?? {};
  requireValue(
    record?.version === 0 &&
      !Object.hasOwn(record, "error") &&
      Array.isArray(transaction) &&
      transaction.length === 2 &&
      transaction[1] === "base64" &&
      typeof transaction[0] === "string" &&
      transaction[0].length === 292,
  );
  const indexed = Object.hasOwn(record, "transactionIndex");
  if (indexed)
    requireValue(
      Number.isSafeInteger(transactionIndex) && transactionIndex >= 0,
    );
  const wire = Uint8Array.from(atob(transaction[0]), (c) => c.charCodeAt(0));
  // Exactly one signature and one 152-byte v0 message. checkFinalizedRecord
  // also compares the original base64 to a canonical encoding of these bytes.
  requireValue(
    wire.length === 217 &&
      wire[0] === 1 &&
      expected.every((byte, i) => byte === wire[i + 1]) &&
      wire[65] === 0x80,
  );
  const message = wire.slice(65);
  const payer = message.subarray(5, 37);
  const transfer = reviewTransfer(message, {
    genesisHash: mainnetGenesis,
    sender: wallet(bs58.encode(payer)),
    recipient: wallet(bs58.encode(message.subarray(37, 69))),
    maxLamports: String(Number.MAX_SAFE_INTEGER),
  });
  requireValue(
    ed25519.verify(expected, message, payer, { zip215: false }),
    "Invalid Solana payer signature.",
  );
  requireValue(
    meta?.fee === baseFee &&
      !Object.hasOwn(meta, "error") &&
      meta.returnData == null &&
      empty(meta.rewards) &&
      empty(meta.preTokenBalances) &&
      empty(meta.postTokenBalances),
    "Unexpected side effects or network fee for a single SOL transfer.",
  );
  // The shared verifier checks execution, static accounts, no CPI or lookups,
  // and exact integer balance changes for all three accounts including fees.
  const { details, slot, fee } = checkFinalizedRecord(record, wire, transfer);
  return Object.freeze({
    signature,
    slot,
    ...(indexed ? { transactionIndex } : {}),
    sender: details.sender,
    recipient: details.recipient,
    lamports: details.lamports,
    feeLamports: fee,
    message,
  });
}

export async function readPublicTransferRecord(signature) {
  decodeSignature(signature);
  requireValue(
    (await mainnetSettlementRpc("getGenesisHash", [])) === mainnetGenesis,
    "Wrong Solana network.",
  );
  const record = await mainnetSettlementRpc("getTransaction", [
    signature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  if (record === null)
    throw Object.assign(Error("No finalized mainnet transaction found."), {
      code: "QAVVI_NOT_FINALIZED",
    });
  return { transfer: checkPublicTransfer(signature, record), record };
}

export async function readPublicTransfer(signature) {
  return (await readPublicTransferRecord(signature)).transfer;
}
