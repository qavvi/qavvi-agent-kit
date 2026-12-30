// A portable, public RPC observation. No Capsule openings, provider URLs or
// free-form logs belong in it. The external signature identifies the transfer.
import { bytesToHex } from "@noble/hashes/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import {
  checkPublicBlock,
  checkPublicStatus,
  readPublicBlockRecord,
} from "./public-block.js";
import { checkPublicTransfer, readPublicTransferRecord } from "./public-transfer.js";
import { decodePublicRecord, decodeRpcJson } from "./readiness-archive.js";
import { fields } from "./wire.js";
import { publicPaymentSlotWindow, publicSolOrder } from "./payment-terms.js";

const version = "qavvi-public-payment-record-v1";
const invalid = "Invalid public payment record for this signature.";
const digest = (bytes) => bytesToHex(sha256(bytes));
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const size = Object.getOwnPropertyDescriptor(typedArray, "byteLength").get;
const tag = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag).get;

export async function capturePublicPaymentRecord(options) {
  const { signature } = fields(options, ["signature"]);
  const { transfer, record } = await readPublicTransferRecord(signature);
  const { slot, transactionIndex } = transfer;
  const { position, status, block } = await readPublicBlockRecord(
    signature, slot, transactionIndex,
  );
  return project(record, status, block, position);
}

// Accept only the original result values as bytes. The application must
// correlate requests and responses before handing the results to the SDK.
export function importPublicPaymentRecord(options) {
  const input = fields(options, [
    "expectedSignature", "genesis", "transaction", "status", "block",
  ]);
  try {
    const { expectedSignature: signature } = input;
    if (decodeRpcJson("getGenesisHash", input.genesis) !== mainnetGenesis) throw Error();
    const record = decodeRpcJson("getTransaction", input.transaction);
    const { slot, transactionIndex } = checkPublicTransfer(signature, record);
    const status = decodeRpcJson("getSignatureStatuses", input.status);
    checkPublicStatus(signature, status, slot);
    const block = decodeRpcJson("getBlock", input.block);
    const position = checkPublicBlock(signature, slot, transactionIndex, block);
    return project(record, status, block, position);
  } catch {
    throw Error(invalid);
  }
}

function project(record, status, block, position) {
  // Project only verified fields after validating the full provider replies.
  // The index always comes from the complete ordered list, even if omitted
  // in getTransaction. Keep the context slot separate from the transfer slot.
  const { slot } = record;
  const { err, fee, preBalances, postBalances } = record.meta;
  const [entry] = status.value;
  return {
    version,
    genesisHash: mainnetGenesis,
    transaction: {
      version: record.version,
      slot,
      transactionIndex: position.transactionIndex,
      transaction: record.transaction,
      meta: { err, fee, preBalances, postBalances },
    },
    status: {
      context: { slot: status.context.slot },
      value: [{
        slot: entry.slot,
        err: entry.err,
        confirmations: entry.confirmations,
        confirmationStatus: entry.confirmationStatus,
      }],
    },
    block: { slot, blockhash: position.blockhash, signatures: block.signatures },
  };
}

function checkShape(snapshot) {
  const { genesisHash, transaction, status, block } = fields(snapshot, [
    "version", "genesisHash", "transaction", "status", "block",
  ]);
  if (snapshot.version !== version || genesisHash !== mainnetGenesis) throw Error();
  fields(transaction, ["version", "slot", "transactionIndex", "transaction", "meta"]);
  fields(transaction.meta, ["err", "fee", "preBalances", "postBalances"]);
  fields(status, ["context", "value"]);
  fields(status.context, ["slot"]);
  if (!Array.isArray(status.value) || status.value.length !== 1) throw Error();
  fields(status.value[0], ["slot", "err", "confirmations", "confirmationStatus"]);
  fields(block, ["slot", "blockhash", "signatures"]);
}

// A local order is a caller constraint. Never read it from an archive.
// Reject an explicitly empty pin, including on otherwise unpinned replays.
export function publicRecordOptions(options, names) {
  const ordered = options && Object.hasOwn(options, "expectedSolTransfer");
  const windowed = options && Object.hasOwn(options, "paymentSlotWindow");
  if (windowed && !ordered) throw Error("A payment slot window requires a SOL order.");
  if (ordered) names.push("expectedSolTransfer");
  if (windowed) names.push("paymentSlotWindow");
  const input = fields(options, names);
  return {
    ...input,
    expectedSolTransfer: ordered ? publicSolOrder(input.expectedSolTransfer) : undefined,
    paymentSlotWindow: windowed ? publicPaymentSlotWindow(input.paymentSlotWindow) : undefined,
  };
}

// Use one owned byte snapshot for the digest and parser, including for
// offset Buffer views. Never hash a stringification of the supplied object.
export function replayEvidence(expectedSignature, input, pin, order, bounds) {
  try {
    if (tag.call(input) !== "Uint8Array" || size.call(input) > 5 * 1024 * 1024)
      throw Error();
    const bytes = new Uint8Array(input);
    const recordSha256 = digest(bytes);
    if (pin !== undefined && pin !== recordSha256) throw Error();
    const saved = decodePublicRecord(bytes);
    checkShape(saved);
    const { transaction, status, block } = saved;
    const { message, ...transfer } = checkPublicTransfer(expectedSignature, transaction);
    // Compare only authenticated instruction fields. The sender's reported
    // debit also includes a fee and cannot serve as the invoice amount.
    if (order && (
      transfer.sender !== order.sender ||
      transfer.recipient !== order.recipient ||
      transfer.lamports !== order.lamports
    )) throw Error(invalid);
    checkPublicStatus(expectedSignature, status, transfer.slot);
    const position = checkPublicBlock(
      expectedSignature, transfer.slot, transfer.transactionIndex, block,
    );
    // Only the RPC-reported transfer slot is relevant. A later status read
    // or a fresh hardware audit cannot move an older payment into the window.
    if (bounds && (transfer.slot < bounds.firstSlot || transfer.slot > bounds.lastSlot))
      throw Error(invalid);
    const summary = Object.freeze({
      ...transfer,
      ...position,
      ...(order && { solTransferMatched: true }),
      ...(bounds && { reportedSlotInWindow: true }),
      scope: "archived-public-transfer",
      network: "mainnet-beta",
      messageSha256: digest(message),
      recordSha256,
      digestChecked: pin !== undefined,
      statusContextSlot: status.context.slot,
      blockSignaturesSha256: digest(new TextEncoder().encode(JSON.stringify(block.signatures))),
      preBalances: Object.freeze(transaction.meta.preBalances),
      postBalances: Object.freeze(transaction.meta.postBalances),
      walletSignature: "Ed25519",
      finalitySource: "archived-solana-rpc",
      consensusVerified: false,
      hardwareVerified: false,
      preSigningReviewVerified: false,
      authorizesSigning: false,
      authorizesCredit: false,
    });
    return { summary, message, transaction };
  } catch {
    throw Error(invalid);
  }
}

export function replayPublicPaymentRecord(options) {
  return replayPublicPaymentEvidence(options).summary;
}

// Internal only. Local execution must consume the same parsed transaction
// that passed the digest, signature, order, status and block checks.
export function replayPublicPaymentEvidence(options) {
  const names = ["expectedSignature", "record"];
  const pinned = options && Object.hasOwn(options, "expectedSha256");
  if (pinned) names.push("expectedSha256");
  const input = publicRecordOptions(options, names);
  if (pinned && typeof input.expectedSha256 !== "string") throw Error(invalid);
  return replayEvidence(
    input.expectedSignature, input.record, input.expectedSha256, input.expectedSolTransfer,
    input.paymentSlotWindow,
  );
}

export function comparePublicPaymentRecords(options) {
  return comparePublicPaymentEvidence(options).summary;
}

// The CLI can replay the agreed transaction without opening either file
// again. Keep the parsed transaction out of the public SDK and bundle reports.
export function comparePublicPaymentEvidence(options) {
  const names = ["expectedSignature", "record", "reference"];
  const pinned = options && (Object.hasOwn(options, "expectedSha256") ||
    Object.hasOwn(options, "expectedReferenceSha256"));
  if (pinned) names.push("expectedSha256", "expectedReferenceSha256");
  const input = publicRecordOptions(options, names);
  if (pinned && (typeof input.expectedSha256 !== "string" ||
      typeof input.expectedReferenceSha256 !== "string")) throw Error(invalid);
  return comparePair(input);
}

// The bundle verifier already pins its enclosing file, so it can supply
// only a reference digest. Standalone comparisons require both or neither.
export function compareEvidence(input) {
  return comparePair(input).summary;
}

function comparePair({
  expectedSignature, record, reference, expectedSha256, expectedReferenceSha256, expectedSolTransfer,
  paymentSlotWindow,
}) {
  const { summary: current, transaction } = replayEvidence(
    expectedSignature, record, expectedSha256, expectedSolTransfer, paymentSlotWindow,
  );
  const { summary: prior } = replayEvidence(
    expectedSignature, reference, expectedReferenceSha256, expectedSolTransfer, paymentSlotWindow,
  );
  // Independent queries can observe the same transfer at different context
  // slots. Report both read heights without treating that as a payment change.
  const differences = [
    "messageSha256", "slot", "blockhash", "transactionIndex",
    "blockSignaturesSha256", "preBalances", "postBalances",
  ].filter((key) => JSON.stringify(current[key]) !== JSON.stringify(prior[key]));
  const summary = Object.freeze({
    matches: differences.length === 0,
    ...(expectedSolTransfer && { solTransferMatched: true }),
    ...(paymentSlotWindow && differences.length === 0 && { reportedSlotInWindow: true }),
    identicalBytes: current.recordSha256 === prior.recordSha256,
    differences: Object.freeze(differences),
    record: current,
    reference: prior,
    independentSourcesVerified: false,
    consensusVerified: false,
    authorizesCredit: false,
    authorizesSigning: false,
  });
  // Both snapshots authenticate the same signature, message, fixed fee
  // and balances on a match. A disagreement has no common input to run.
  return { summary, transaction: summary.matches ? transaction : undefined };
}
