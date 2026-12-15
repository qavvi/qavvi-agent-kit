import bs58 from "bs58";
import { verifySolanaReview } from "./review.js";
import { normalizePolicy } from "./transfer.js";

import { devnetRpc as readRpc, genesis } from "./devnet-rpc.js";

const rpcError = "Could not verify the finalized devnet RPC record.";

function requireValue(ok, reason = rpcError) {
  if (!ok) throw Error(reason);
}

function signedCandidate(signature, message) {
  const error = "Expected one devnet transaction signature.";
  requireValue(
    typeof signature === "string" &&
      signature.length >= 64 &&
      signature.length <= 88,
    error,
  );
  const sig = bs58.decodeUnsafe(signature);
  requireValue(
    sig?.length === 64 && sig.some(Boolean) && bs58.encode(sig) === signature,
    error,
  );
  requireValue(
    typeof message === "string" && message.length <= 1556,
    "Invalid Solana review message.",
  );
  return Uint8Array.of(
    1,
    ...sig,
    ...Uint8Array.from(atob(message), (c) => c.charCodeAt(0)),
  );
}

function balances(values) {
  requireValue(
    Array.isArray(values) &&
      values.length === 3 &&
      values.every((v) => Number.isSafeInteger(v) && v >= 0),
  );
  return values.map(BigInt);
}

// The decoder has already restricted this to an exact, single-instruction
// System transfer. The keys are payer, recipient and System Program, in order.
function checkAmounts(meta, lamports) {
  const { fee, preBalances, postBalances } = meta;
  requireValue(Number.isSafeInteger(fee) && fee > 0);
  const before = balances(preBalances);
  const after = balances(postBalances);
  const amount = BigInt(lamports);
  requireValue(
    before[0] - after[0] === amount + BigInt(fee) &&
      after[1] - before[1] === amount &&
      before[2] === after[2],
    "Devnet balance changes disagree with the transfer or fee.",
  );
  return fee;
}

// This is a read-only check. The RPC is trusted for finality and balances.
// The wallet signature and signed review bind the exact transaction locally.
export async function verifyDevnetSettlement({
  review,
  workerPin,
  verifyHardware,
  signature,
  fetch: fetcher = globalThis.fetch,
}) {
  const saved = structuredClone(review);
  requireValue(
    normalizePolicy(saved?.policy).genesisHash === genesis,
    "Expected a native SOL review for Solana devnet.",
  );
  const candidate = signedCandidate(signature, saved.message);
  const checked = await verifySolanaReview({
    review: saved,
    workerPin,
    verifyHardware,
    candidate,
    format: "transaction",
  });
  requireValue(
    checked.matches && checked.signature === "verified",
    "The wallet signature does not match the reviewed transaction.",
  );
  requireValue(
    (await readRpc(fetcher, "getGenesisHash", [])) === genesis,
    "Wrong Solana network.",
  );
  const confirmed = await readRpc(fetcher, "getTransaction", [
    signature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  if (confirmed === null) {
    const pending = Error("No finalized devnet transaction found.");
    pending.code = "QAVVI_NOT_FINALIZED";
    throw pending;
  }
  const { slot, version, transaction, meta } = confirmed;
  requireValue(Number.isSafeInteger(slot) && slot > 0);
  requireValue(
    version === (checked.transfer.format === "v0" ? 0 : "legacy") &&
      Array.isArray(transaction) &&
      transaction.length === 2 &&
      transaction[1] === "base64" &&
      transaction[0] === btoa(String.fromCharCode(...candidate)),
    "The finalized transaction differs from the signed review.",
  );
  requireValue(
    meta?.err === null &&
      (!Object.hasOwn(meta, "status") ||
        (meta.status?.Ok === null && Object.keys(meta.status).length === 1)),
    "Successful devnet execution could not be confirmed.",
  );
  const fee = checkAmounts(meta, checked.transfer.lamports);
  return Object.freeze({
    slot,
    fee,
    signature,
    hardwareVerified: checked.verified.hardwareVerified,
  });
}
