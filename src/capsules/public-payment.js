// A purpose-built public audit of a historical SOL transfer. A wallet review,
// recovery archive, signing handle or user-selected endpoint is never an input.
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { version, authenticate, auditInput, auditRecord, checkPosition } from "./public-audit.js";
import { paymentTransport, paymentTrust } from "./payment-trust.js";
import { readPublicBlock } from "./public-block.js";
import { decodeSignature, readPublicTransfer } from "./public-transfer.js";
import { reviewSolanaTransaction } from "./solana.js";
import { fields } from "./wire.js";

export {
  capturePublicPaymentRecord,
  comparePublicPaymentRecords,
  importPublicPaymentRecord,
  replayPublicPaymentRecord,
} from "./public-record.js";

export { createPublicPaymentBundle, verifyPublicPaymentBundle } from "./public-bundle.js";

async function observe(signature) {
  const { message, slot, transactionIndex, ...details } =
    await readPublicTransfer(signature);
  const position = await readPublicBlock(signature, slot, transactionIndex);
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
  return { summary, input: auditInput(summary, message) };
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
  const record = auditRecord(audit, expectedSignature);
  const capsule = structuredClone(record.capsule);
  const { summary, input } = await observe(expectedSignature);
  checkPosition(summary, record);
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
