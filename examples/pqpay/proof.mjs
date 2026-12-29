// PQ402's hosted, two-signer SOL profile. No automatic network access.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  ASSET_SOL, NETWORK_EDGENET_PQ, SCHEME_ML_DSA_44,
  base58Decode, base58Encode, bytesToBase64, computeTransactionId,
  isCanonicalPaymentMessage, parseTransactionV2, verifyReceipt, verifyTypedSignature,
} from "@pq402xyz/sdk";
import { readPacket } from "../../cli/vote-input.mjs";
import { edgenetReadRpc } from "../../src/capsules/devnet-rpc.js";
import { verifyReadinessExecution } from "../../src/capsules/readiness.js";
import { inspectTypedTransaction } from "../../src/capsules/typed-signers.js";
import { copyEvidence } from "../../src/capsules/public-envelope.js";
import { fields } from "../../src/capsules/wire.js";
import { parseProjectJson } from "../../src/project-json.mjs";

// Pin this particular Edgenet generation without changing the SDK's other readers.
export const genesis = "AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC";
const maxBytes = 131072;
export const publicPayment = Object.freeze({
  sha256: "9d1a1a7be05494ed49960c16795de7225ed9f77920c9cb7c29af109b0c428b8e",
  transactionId: "92d7b2c11d472c49614ca3a6dacf677e378432eeeeeae1daba6ae81ca4117d92",
  payer: "3Ro5hFRT6kFgncuuxsQfjRjJJ2VxXzh9TaEiMgrrsHcc",
  payTo: "DNQojCoh8EgXcxag2zNs3t7Ez6BcbE33ZEUbAe7L6qKV",
  amountLamports: "1000000",
  resource: "https://pq402.com/api/v1/paid/solana-snapshot",
});
export const txOptions = Object.freeze({
  encoding: "base64", commitment: "finalized", maxSupportedTransactionVersion: 2,
});
function check(ok) {
  if (!ok) throw Error();
}
function decode(body) {
  check(typeof body === "string");
  return parseProjectJson(Buffer.from(body), 65536);
}

// Each response must answer the corresponding request once, even if two
// envelopes carry the same JSON-RPC ID. Never follow URLs from an archive.
function observations(rpc, { id, slot, blockTime, wire }) {
  check(Array.isArray(rpc) && rpc.length === 6);
  function result(method, params) {
    const matches = rpc.filter(({ request }) => request.method === method);
    check(matches.length === 1);
    const { url, status, request, body } = matches[0];
    check(url === "https://edgenet.solana.com" && status === 200);
    check(request.jsonrpc === "2.0" && Number.isSafeInteger(request.id));
    check(isDeepStrictEqual(request.params, params));
    const response = fields(decode(body), ["jsonrpc", "id", "result"]);
    check(response.jsonrpc === "2.0" && response.id === request.id);
    return response.result;
  }
  check(result("getGenesisHash", []) === genesis);
  result("getVersion", []); // Context only. No version claim.
  const statuses = result("getSignatureStatuses", [[id], { searchTransactionHistory: true }]);
  check(Array.isArray(statuses.value) && statuses.value.length === 1);
  const [status] = statuses.value;
  check(Number.isSafeInteger(statuses.context.slot) && statuses.context.slot >= slot);
  check(status.slot === slot && status.confirmationStatus === "finalized" &&
    status.err === null && status.confirmations === null && isDeepStrictEqual(status.status, { Ok: null }));
  const tx = result("getTransaction", [id, txOptions]);
  check(tx.slot === slot && tx.blockTime === blockTime && tx.transaction[0] === wire);
  check(Number.isSafeInteger(blockTime) && blockTime > 0 && result("getBlockTime", [slot]) === blockTime);
  const block = result("getBlock", [slot, {
    transactionDetails: "signatures", rewards: false,
    commitment: "finalized", maxSupportedTransactionVersion: 2,
  }]);
  // In this recording the signatures-only RPC lists a padded v2 ID.
  // This is a consistency check, not a third transaction signature.
  const entry = base58Encode(Buffer.from(id + "ff".repeat(32), "hex"));
  check(block.blockTime === blockTime && Array.isArray(block.signatures));
  check(Number.isSafeInteger(tx.transactionIndex) && block.signatures[tx.transactionIndex] === entry);
  check(block.signatures.filter((s) => s === entry).length === 1);
  return tx;
}

function payment(proof, expected, wire) {
  const { payer, payTo, resource, amountLamports: amount, transactionId } = expected;
  const { terms, answer, transaction, signatures } = proof;
  const network = NETWORK_EDGENET_PQ;
  check(proof.network.id === network && proof.network.genesisHash === genesis);
  check(terms.url === resource && terms.method === "GET" && terms.status === 402);
  check(answer.url === resource && answer.method === "POST" && answer.status === 200);
  const challenge = decode(terms.body);
  check(challenge.x402Version === 2 && challenge.resource.url === resource);
  check(Array.isArray(challenge.accepts) && [1, 2].includes(challenge.accepts.length));
  const [offer, alias] = challenge.accepts;
  const { extra } = fields(offer, [
    "scheme", "network", "amount", "asset", "payTo", "maxTimeoutSeconds", "extra",
  ]);
  fields(extra, [
    "asset", "feePayer", "feePayerPublicKey", "feePayerBump", "recentBlockhash",
    "transactionVersion", "signatureScheme", "receiptPublicKey",
  ]);
  // The public challenge repeats the native SOL offer under the mint alias.
  // A second price, split or destination would need a different verifier.
  if (challenge.accepts.length === 2) {
    const { feePayerPublicKey, receiptPublicKey, ...shared } = extra;
    check(isDeepStrictEqual(alias, {
      ...offer, asset: "So11111111111111111111111111111111111111112",
      extra: { ...shared, sameAs: 0 },
    }));
  }
  check(offer.scheme === "exact" && offer.network === network && offer.asset === ASSET_SOL);
  check(typeof amount === "string" && /^[1-9][0-9]{0,19}$/.test(amount) &&
    amount === offer.amount && offer.payTo === payTo && payTo !== payer);
  check(extra.asset === ASSET_SOL && extra.feePayer === payTo &&
    extra.signatureScheme === "ml-dsa-44" && extra.transactionVersion === 2);

  const inspected = inspectTypedTransaction(wire);
  const parsed = parseTransactionV2(wire);
  check(transactionId === transaction.id && computeTransactionId(wire) === transactionId);
  check(inspected.allMlDsa44 && inspected.signers.length === 2 && parsed.signatures.length === 2);
  check(inspected.lifetime === extra.recentBlockhash && inspected.feePayer.bump === extra.feePayerBump);
  check(extra.feePayerPublicKey === bytesToBase64(parsed.signatures[0].publicKey));
  check(isCanonicalPaymentMessage(parsed, {
    feePayer: base58Decode(payTo), payer: base58Decode(payer),
    payTo: base58Decode(payTo), lamports: BigInt(amount),
  }));

  check(Array.isArray(signatures) && signatures.length === 3);
  for (const [i, address] of [payTo, payer].entries()) {
    const { scheme, publicKey, signature } = parsed.signatures[i];
    check(scheme === SCHEME_ML_DSA_44 && verifyTypedSignature(parsed, i));
    check(inspected.signers[i].address === address && base58Encode(parsed.addresses[i]) === address);
    const row = signatures.find((s) => s.role === (i === 0 ? "fee payer" : "buyer"));
    check(row.address === address && row.scheme === "ML-DSA-44" &&
      row.publicKey === bytesToBase64(publicKey) && row.signature === bytesToBase64(signature));
  }

  const response = decode(answer.body);
  check(response.ok === true && response.network === network && response.transaction === transactionId);
  const { receipt } = response;
  const row = signatures.find((s) => s.role === "receipt");
  check(row.scheme === "ML-DSA-65" && row.signature === receipt.signature &&
    row.publicKey === receipt.publicKey && extra.receiptPublicKey === receipt.publicKey);
  check(receipt.fields.transaction === transactionId && receipt.fields.payer === payer &&
    receipt.fields.mode === network);
  // The SDK trusts its published facilitator key, never a key chosen by the file.
  check(verifyReceipt(receipt, { network, asset: ASSET_SOL, amount, payTo, resource }).valid);
}

function verify(input, pins) {
  try {
    const expected = fields(pins, Object.keys(publicPayment));
    const bytes = copyEvidence(input, maxBytes);
    check(createHash("sha256").update(bytes).digest("hex") === expected.sha256);
    const proof = parseProjectJson(bytes, maxBytes);
    const { transaction } = proof;
    check(typeof transaction.wire === "string" && transaction.wire.length <= 10924);
    const wire = new Uint8Array(Buffer.from(transaction.wire, "base64"));
    check(bytesToBase64(wire) === transaction.wire);
    payment(proof, expected, wire);
    const tx = observations(proof.rpc, transaction);
    const report = verifyReadinessExecution(wire, tx);
    check(report.transactionId === expected.transactionId && report.execution === "success");
    check(report.verification === "system-transfers" && report.balanceReplayVerified &&
      report.transfers.length === 1);
    const [transfer] = report.transfers;
    check(transfer.sender === expected.payer && transfer.recipient === expected.payTo &&
      transfer.lamports === expected.amountLamports);
    const summary = Object.freeze({
      network: NETWORK_EDGENET_PQ, transactionId: report.transactionId, slot: report.slot,
      amountLamports: transfer.lamports, feeLamports: report.feeLamports,
      recipientNetLamports: report.accountDeltas[0].deltaLamports,
      transactionSignatures: 2, transactionScheme: "ML-DSA-44", receiptScheme: "ML-DSA-65",
      receiptVerified: true, balanceReplayVerified: true, archiveReportsFinalized: true,
      finalityVerified: false, authorizesCredit: false,
    });
    return { summary, tx, proof };
  } catch {
    throw Error("PQPay proof did not match the expected payment.");
  }
}

export function verifyPQPayProof(input, pins) {
  return verify(input, pins).summary;
}

export function publicRecording() {
  const file = fileURLToPath(new URL("./fixtures/payment.json", import.meta.url));
  return verify(readPacket(file, maxBytes), publicPayment);
}

// Only this public example can query the network. A private proof and its
// transaction ID must never be sent to a provider by the offline verifier.
export async function replayPublicPayment(args) {
  const live = isDeepStrictEqual(args, ["--live"]);
  if (!live && !isDeepStrictEqual(args, [])) throw Error("Usage: node replay.mjs [--live]");
  const { summary, tx } = publicRecording();
  if (live) {
    const read = (method, params = []) => edgenetReadRpc(globalThis.fetch, method, params);
    check(await read("getGenesisHash") === genesis);
    const current = await read("getTransaction", [publicPayment.transactionId, txOptions]);
    check(isDeepStrictEqual(current, tx));
    check(await read("getGenesisHash") === genesis);
  }
  return { ...summary, liveRpcMatched: live };
}
