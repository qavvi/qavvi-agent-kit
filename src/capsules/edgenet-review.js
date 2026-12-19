// The deployed TDX wallet profile interprets a canonical v0 SOL transfer.
// Check the entire native v2 envelope locally and bind it into the challenge.
// No signing, transaction export, simulation or submission is performed here.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, hexToBytes } from "@noble/hashes/utils.js";
import measurements from "../../docs/tdx/qavvi-tdx-measurements-eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3.json" with { type: "json" };
import { createTdxVerifier } from "./tdx-verify.js";
import { capsuleHttpTransport } from "./http.js";
import { createTransferMessage, normalizePolicy } from "./transfer.js";
import { inspectSolanaTransaction, reviewSolanaTransaction } from "./solana.js";
import {
  edgenetGenesis as genesisHash,
  inspectEdgenetMessage,
} from "./edgenet.js";
import { edgenetReadRpc } from "./devnet-rpc.js";
import { fields } from "./wire.js";

const workerPin =
  "eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3";
const version = "qavvi.edgenet.v2.system-transfer.review.v1";
const utf8 = new TextEncoder();
const domain = utf8.encode(version);
const trusted = Object.freeze({
  workerPin,
  verifyHardware: createTdxVerifier({ measurements }),
});
function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function project(message, limits) {
  const policy = normalizePolicy(limits);
  check(policy.genesisHash === genesisHash, "Expected Solana Edgenet policy.");
  check(
    message instanceof Uint8Array && message.length === 164,
    "Expected an unsigned Edgenet v2 transfer.",
  );
  const native = new Uint8Array(message);
  const { blockhash, sender, recipient, lamports } =
    inspectEdgenetMessage(native);
  check(
    sender === policy.sender &&
      recipient === policy.recipient &&
      BigInt(lamports) <= BigInt(policy.maxLamports),
    "Transfer exceeds wallet policy or accounts differ.",
  );
  const projection = createTransferMessage({
    sender,
    recipient,
    lamports,
    recentBlockhash: blockhash,
    format: "v0",
  });
  return { policy, native, projection, blockhash };
}

// Fixed-width nonce, genesis and message. The existing attestation nonce and
// the worker's signed, salted commitment both cover this challenge.
function challengeFor(native, nonce) {
  check(
    typeof nonce === "string" && /^[0-9a-f]{64}$/.test(nonce),
    "Invalid Edgenet review nonce.",
  );
  return bytesToHex(
    sha256(
      concatBytes(domain, hexToBytes(nonce), bs58.decode(genesisHash), native),
    ),
  );
}

async function inspect(
  { native, projection, policy },
  privateReview,
  workerPin,
  verifyHardware,
) {
  const review = fields(structuredClone(privateReview), [
    "version",
    "nonce",
    "capsule",
    "opening",
  ]);
  check(
    review.version === version &&
      review.capsule?.evidence?.manifest?.model ===
        "qavvi/solana-tdx-wallet-v1" &&
      typeof verifyHardware === "function",
    "Expected an attested Edgenet wallet review.",
  );
  const result = await inspectSolanaTransaction({
    message: projection,
    policy,
    workerPin,
    verifyHardware,
    challenge: challengeFor(native, review.nonce),
    capsule: review.capsule,
    opening: review.opening,
  });
  check(
    result.hardwareVerified && result.transfer.format === "v0",
    "Hardware review required.",
  );
  const receipt = review.capsule.evidence.receipt;
  // A stable identifier for privately retained evidence, not public proof.
  const receiptSha256 = bytesToHex(
    sha256(utf8.encode(JSON.stringify(receipt, Object.keys(receipt).sort()))),
  );
  return Object.freeze({
    workerPin,
    receiptSha256,
    expiresAt: result.expiresAt,
    hardwareVerified: true,
    scope: "system-transfer-v0-projection",
  });
}

async function verifyNetwork(connection, blockhash, minContextSlot) {
  check(
    (await connection.getGenesisHash()) === genesisHash,
    "Wrong Solana cluster.",
  );
  const result = await connection.isBlockhashValid(blockhash, {
    commitment: "confirmed",
    minContextSlot,
  });
  const slot = result?.context?.slot;
  check(
    result?.value === true &&
      Number.isSafeInteger(slot) &&
      slot >= minContextSlot,
    "Expired Edgenet blockhash or stale RPC response.",
  );
  return slot;
}

export async function reviewEdgenetTransfer({
  message,
  policy,
  store,
  workerPin,
  verifyHardware,
  transport,
  connection,
}) {
  const projected = project(message, policy);
  const slot = await verifyNetwork(connection, projected.blockhash, 1);
  const nonce = store.issue();
  const disclosure = await reviewSolanaTransaction({
    message: projected.projection,
    policy: projected.policy,
    workerPin,
    verifyHardware,
    transport,
    walletPolicy: true,
    challenge: challengeFor(projected.native, nonce),
  });
  const review = Object.freeze({ version, nonce, ...disclosure });
  const evidence = await inspect(projected, review, workerPin, verifyHardware);
  await verifyNetwork(connection, projected.blockhash, slot);
  check(
    Date.now() < evidence.expiresAt &&
      store.consume(nonce, evidence.expiresAt) === true &&
      Date.now() < evidence.expiresAt,
    "Expired or already used Edgenet challenge.",
  );
  const latest = project(message, policy);
  check(
    latest.native.every((b, i) => b === projected.native[i]) &&
      latest.policy.maxLamports === projected.policy.maxLamports,
    "Edgenet review inputs changed.",
  );
  return Object.freeze({ review, evidence });
}

// Reproduce a historical review. This cannot grant permission to sign.
export async function verifyEdgenetTransfer({
  message,
  policy,
  review,
  workerPin,
  verifyHardware,
}) {
  return inspect(project(message, policy), review, workerPin, verifyHardware);
}

export async function reviewWithQavvi(input) {
  const values = fields(input, ["message", "policy", "store"]);
  return reviewEdgenetTransfer({
    ...values,
    ...trusted,
    transport: capsuleHttpTransport({
      // Fixed production alias for this test profile. No transport fallback.
      url: "https://qavvi.vercel.app/api/solana/v1/tdx",
    }),
    connection: {
      getGenesisHash: () =>
        edgenetReadRpc(globalThis.fetch, "getGenesisHash", []),
      isBlockhashValid: (hash, options) =>
        edgenetReadRpc(globalThis.fetch, "isBlockhashValid", [hash, options]),
    },
  });
}

export async function verifyWithQavvi(input) {
  return verifyEdgenetTransfer({
    ...fields(input, ["message", "policy", "review"]),
    ...trusted,
  });
}
