// A purpose-built public audit of a historical SOL transfer. A wallet review,
// recovery archive, signing handle or user-selected endpoint is never an input.
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import { paymentTransport, paymentTrust } from "./payment-trust.js";
import { readPublicBlock } from "./public-block.js";
import { decodeSignature, readPublicTransfer } from "./public-transfer.js";
import { inspectSolanaTransaction, reviewSolanaTransaction } from "./solana.js";
import { address, fields } from "./wire.js";

export {
  capturePublicPaymentRecord,
  comparePublicPaymentRecords,
  importPublicPaymentRecord,
  replayPublicPaymentRecord,
} from "./public-record.js";

const version = "qavvi-public-payment-audit-v1";
const invalid = "Expected a public post-settlement audit for this transfer.";

async function observe(signature) {
  const { message, slot, transactionIndex, ...details } =
    await readPublicTransfer(signature);
  const position = await readPublicBlock(signature, slot, transactionIndex);
  const { blockhash, transactionIndex: index } = position;
  // This domain binds the commitment to an observed block and the actual
  // signature. It cannot be reused as a merchant's original payment review.
  const challenge = bytesToHex(
    sha256(
      new TextEncoder().encode(
        JSON.stringify([version, mainnetGenesis, signature, slot, blockhash, index]),
      ),
    ),
  );
  const policy = {
    genesisHash: mainnetGenesis,
    sender: details.sender,
    recipient: details.recipient,
    maxLamports: details.lamports,
  };
  const summary = Object.freeze({
    ...details,
    slot,
    ...position,
    network: "mainnet-beta",
    messageSha256: bytesToHex(sha256(message)),
    walletSignature: "Ed25519",
    finalitySource: "solana-rpc",
    consensusVerified: false,
    preSigningReviewVerified: false,
    authorizesSigning: false,
  });
  return { summary, input: { message, policy, challenge } };
}

export async function inspectPublicPayment(options) {
  const { signature } = fields(options, ["signature"]);
  const { summary } = await observe(signature);
  return Object.freeze({
    ...summary,
    scope: "public-transfer",
    hardwareVerified: false,
  });
}

async function authenticate(input, capsule, salt, trust) {
  if (capsule?.evidence?.manifest?.model !== "qavvi/solana-tdx-wallet-v1")
    throw Error(invalid);
  const result = await inspectSolanaTransaction({
    ...input,
    ...trust,
    capsule,
    opening: salt,
  });
  if (result.hardwareVerified !== true) throw Error(invalid);
  return result;
}

export async function createPublicPaymentAudit(options) {
  const { signature } = fields(options, ["signature"]);
  const { summary, input } = await observe(signature);
  // Only now request a new attestation. This salt is generated solely for
  // this public use, never retrieved from a private approval or a backup.
  const trust = paymentTrust();
  const { capsule, opening: publicSalt } = await reviewSolanaTransaction({
    ...input,
    ...trust,
    walletPolicy: true,
    transport: paymentTransport(),
  });
  await authenticate(input, capsule, publicSalt, trust);
  return Object.freeze({
    version,
    signature,
    slot: summary.slot,
    transactionIndex: summary.transactionIndex,
    blockhash: summary.blockhash,
    publicSalt,
    capsule,
  });
}

export async function verifyPublicPaymentAudit(options) {
  const { expectedSignature, audit } = fields(options, ["expectedSignature", "audit"]);
  decodeSignature(expectedSignature);
  const record = fields(audit, [
    "version", "signature", "slot", "transactionIndex", "blockhash", "publicSalt", "capsule",
  ]);
  if (
    record.version !== version ||
    record.signature !== expectedSignature ||
    !Number.isSafeInteger(record.slot) || record.slot < 1 ||
    !Number.isSafeInteger(record.transactionIndex) || record.transactionIndex < 0 ||
    typeof record.publicSalt !== "string" || !/^[0-9a-f]{64}$/.test(record.publicSalt) ||
    record.capsule?.evidence?.manifest?.model !== "qavvi/solana-tdx-wallet-v1"
  ) throw Error(invalid);
  address(record.blockhash);
  const capsule = structuredClone(record.capsule);
  const { summary, input } = await observe(expectedSignature);
  if (
    summary.slot !== record.slot ||
    summary.blockhash !== record.blockhash ||
    summary.transactionIndex !== record.transactionIndex
  ) throw Error("The public audit disagrees with the finalized block.");
  const checked = await authenticate(input, capsule, record.publicSalt, paymentTrust());
  return Object.freeze({
    ...summary,
    scope: "post-settlement-audit",
    hardwareVerified: true,
    auditSignature: "ML-DSA-65",
    issuedAt: checked.issuedAt,
    commitment: checked.commitment,
  });
}
