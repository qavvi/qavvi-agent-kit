import bs58 from "bs58";
import { verifySolanaReview } from "./review.js";
import { checkFinalizedRecord, signedCandidate } from "./settlement-record.js";
import { amount } from "./wire.js";

import {
  devnetRpc,
  genesis,
  mainnetGenesis,
  mainnetSettlementRpc,
} from "./devnet-rpc.js";

function requireValue(ok, reason) {
  if (!ok) throw Error(reason);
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
  return verifyFinalized({
    saved,
    candidate: signedCandidate(signature, saved?.message),
    workerPin,
    verifyHardware,
    fetcher,
  });
}

// Historical, read-only mainnet verification is opt-in. Never select a
// network from an imported file, RPC response or wallet-provided settings.
export async function verifyMainnetSettlement({
  review,
  workerPin,
  verifyHardware,
  expectedSignature,
  expectedChallenge,
  maxFeeLamports,
  ...unsupported
}) {
  requireValue(
    typeof verifyHardware === "function" &&
      Reflect.ownKeys(unsupported).length === 0,
    "Mainnet verification requires trusted hardware checks and fixed RPC settings.",
  );
  const saved = structuredClone(review);
  if (expectedChallenge !== undefined)
    requireValue(
      saved?.challenge === expectedChallenge,
      "Review does not match this wallet session.",
    );
  return verifyFinalized({
    saved,
    candidate: signedCandidate(expectedSignature, saved?.message),
    workerPin,
    verifyHardware,
    mainnet: true,
    feeCap: maxFeeLamports === undefined ? undefined : amount(maxFeeLamports),
  });
}

// Use the wallet's own returned bytes as the source of the signature. A
// broadcast response (or stale signature in app state) cannot select a trade.
// Verification is read-only and can be repeated while waiting for finality.
export async function verifyDevnetSwapSettlement({
  review,
  signedTransaction,
  workerPin,
  verifyHardware,
  expectedChallenge,
  maxFeeLamports,
  fetch: fetcher = globalThis.fetch,
}) {
  requireValue(
    signedTransaction instanceof Uint8Array &&
      signedTransaction.length > 65 &&
      signedTransaction.length <= 1232 &&
      signedTransaction[0] === 1,
    "Expected a single signed swap transaction.",
  );
  const candidate = new Uint8Array(signedTransaction);
  const saved = structuredClone(review);
  requireValue(
    saved?.policy?.kind === "raydium-swap" &&
      typeof verifyHardware === "function",
    "Expected a hardware-verified Raydium swap review.",
  );
  if (expectedChallenge !== undefined)
    requireValue(
      saved.challenge === expectedChallenge,
      "Swap review does not match this wallet session.",
    );
  return verifyFinalized({
    saved,
    candidate,
    workerPin,
    verifyHardware,
    fetcher,
    requireHardwareSwap: true,
    feeCap: maxFeeLamports === undefined ? undefined : amount(maxFeeLamports),
  });
}

async function verifyFinalized({
  saved,
  candidate,
  workerPin,
  verifyHardware,
  fetcher,
  mainnet = false,
  requireHardwareSwap = false,
  feeCap,
}) {
  const network = mainnet ? "mainnet-beta" : "devnet";
  const expectedGenesis = mainnet ? mainnetGenesis : genesis;
  requireValue(
    saved?.policy?.genesisHash === expectedGenesis,
    "Expected a Solana " + network + " review.",
  );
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
  if (mainnet || requireHardwareSwap)
    requireValue(
      checked.verified.hardwareVerified === true &&
        (!requireHardwareSwap || checked.transfer.kind === "raydium-swap"),
      "Expected a hardware-verified review.",
    );
  const signature = bs58.encode(candidate.subarray(1, 65));
  const readRpc = mainnet
    ? mainnetSettlementRpc
    : (method, params) => devnetRpc(fetcher, method, params);
  requireValue(
    (await readRpc("getGenesisHash", [])) === expectedGenesis,
    "Wrong Solana network.",
  );
  const confirmed = await readRpc("getTransaction", [
    signature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 0,
    },
  ]);
  if (confirmed === null) {
    const pending = Error("No finalized " + network + " transaction found.");
    pending.code = "QAVVI_NOT_FINALIZED";
    throw pending;
  }
  const { details, slot, fee } = checkFinalizedRecord(
    confirmed,
    candidate,
    checked.transfer,
    feeCap,
  );
  return Object.freeze({
    ...details,
    ...(mainnet ? { network } : {}),
    slot,
    fee,
    signature,
    hardwareVerified: checked.verified.hardwareVerified,
  });
}
