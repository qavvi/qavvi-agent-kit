import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { readPacket, readVoteJson } from "../cli/vote-input.mjs";
import { publicSolOrder } from "./capsules/payment-terms.js";
import { comparePublicPaymentRecords, replayPublicPaymentRecord } from "./capsules/public-record.js";
import { decodeSignature } from "./capsules/public-transfer.js";

const signature = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const recordLimit = 5 * 1024 * 1024;
export const publicPaymentInput = z.strictObject(
  { signature },
  { error: "Expected only a public transaction signature." },
);
const slot = z.int().positive();
const paymentSlotWindow = z.strictObject({ firstSlot: slot, lastSlot: slot })
  .refine(({ firstSlot, lastSlot }) => firstSlot <= lastSlot);
const transferPins = {
  signature,
  referenceSha256: digest.optional(),
  expectedSolTransfer: z.unknown().transform(publicSolOrder).optional(),
  paymentSlotWindow: paymentSlotWindow.optional(),
};
const paymentPins = z.strictObject({ ...transferPins, recordSha256: digest });
const auditPins = z.strictObject({ ...transferPins, bundleSha256: digest });

function directoryId(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw Error();
  return `${stat.dev}:${stat.ino}`;
}

// The operator chooses the pins and directory once. Only those pins select
// filenames, never arguments from the agent or fields in the evidence.
function openInbox(directory, schema, label) {
  const approved = new Map();
  let root, identity;
  try {
    if (!isAbsolute(directory)) throw Error();
    root = resolve(directory);
    identity = directoryId(root);
    const entries = readVoteJson(join(root, "pins.json"), 64 * 1024);
    for (const pins of z.array(schema).nonempty().parse(entries)) {
      decodeSignature(pins.signature);
      if (Object.hasOwn(pins, "paymentSlotWindow") && !Object.hasOwn(pins, "expectedSolTransfer"))
        throw Error();
      if (approved.has(pins.signature)) throw Error();
      approved.set(pins.signature, pins);
    }
  } catch {
    throw Error(`Invalid public ${label} inbox or pins.`);
  }

  return (signature) => {
    const pins = approved.get(signature);
    if (!pins || directoryId(root) !== identity) throw Error();
    return { root, pins };
  };
}

// Both verifiers check a single transfer and its recorded RPC position.
// Omit account addresses, raw balances and the full signature list.
function transferSummary(report, pins, verdict = report) {
  // A paired replay needs an explicit match on the whole comparison.
  const ordered = Object.hasOwn(pins, "expectedSolTransfer");
  if (ordered && (!Object.hasOwn(verdict, "solTransferMatched") || verdict.solTransferMatched !== true))
    throw Error();
  // Compare the reported transfer slot after any reference has agreed.
  // A later RPC read or audit cannot bring an old payment into the window.
  const windowed = Object.hasOwn(pins, "paymentSlotWindow");
  if (windowed) {
    const { firstSlot, lastSlot } = pins.paymentSlotWindow;
    if (!ordered || !Number.isSafeInteger(report.slot) || report.slot < firstSlot || report.slot > lastSlot)
      throw Error();
  }
  return {
    scope: report.scope,
    network: report.network,
    recordSha256: report.recordSha256,
    messageSha256: report.messageSha256,
    walletSignature: report.walletSignature,
    payerSignatureVerified: true,
    slot: report.slot,
    transactionIndex: report.transactionIndex,
    statusContextSlot: report.statusContextSlot,
    lamports: report.lamports,
    feeLamports: report.feeLamports,
    reportedBalancesMatch: true,
    ...(ordered && { solTransferMatched: true }),
    ...(windowed && { reportedSlotInWindow: true }),
    reportedStatus: "finalized",
    finalitySource: report.finalitySource,
    consensusVerified: report.consensusVerified,
    hardwareVerified: report.hardwareVerified,
    preSigningReviewVerified: report.preSigningReviewVerified,
    authorizesSigning: report.authorizesSigning,
    authorizesCredit: report.authorizesCredit,
  };
}

export function createPublicPaymentReader(directory) {
  const lookup = openInbox(directory, paymentPins, "payment");
  return ({ signature }) => {
    try {
      const { root, pins } = lookup(signature);
      const expectedSha256 = pins.recordSha256;
      const record = readPacket(join(root, expectedSha256 + ".json"), recordLimit);
      const input = { expectedSignature: signature, expectedSha256, record };
      if (Object.hasOwn(pins, "expectedSolTransfer")) input.expectedSolTransfer = pins.expectedSolTransfer;
      if (pins.referenceSha256 !== undefined) {
        const expectedReferenceSha256 = pins.referenceSha256;
        const reference = readPacket(join(root, expectedReferenceSha256 + ".json"), recordLimit);
        const pair = comparePublicPaymentRecords({ ...input, reference, expectedReferenceSha256 });
        if (!pair.matches) throw Error();
        return {
          ...transferSummary(pair.record, pins, pair),
          digestChecked: pair.record.digestChecked,
          referenceChecked: true,
          referenceSha256: pair.reference.recordSha256,
          referenceDigestChecked: pair.reference.digestChecked,
          referenceIdenticalBytes: pair.identicalBytes,
          referenceStatusContextSlot: pair.reference.statusContextSlot,
          independentSourcesVerified: pair.independentSourcesVerified,
        };
      }
      const report = replayPublicPaymentRecord(input);
      return { ...transferSummary(report, pins), digestChecked: report.digestChecked };
    } catch {
      throw Error("Could not replay the pinned public payment record.");
    }
  };
}

export function createPublicAuditReader(directory) {
  const lookup = openInbox(directory, auditPins, "audit");
  return async ({ signature }) => {
    try {
      const { root, pins } = lookup(signature);
      const { bundleSha256, referenceSha256 } = pins;
      const bundle = readPacket(join(root, bundleSha256 + ".json"), 8 * 1024 * 1024);
      const input = { expectedSignature: signature, expectedSha256: bundleSha256, bundle };
      if (Object.hasOwn(pins, "expectedSolTransfer")) input.expectedSolTransfer = pins.expectedSolTransfer;
      if (referenceSha256 !== undefined) {
        input.reference = readPacket(join(root, referenceSha256 + ".json"), recordLimit);
        input.expectedReferenceSha256 = referenceSha256;
      }
      // Load the hardware verifier only for this tool. Recheck the bundle
      // against the local clock every time, with no network or replay fallback.
      const { verifyPublicPaymentBundle } = await import("./capsules/public-bundle.js");
      const report = await verifyPublicPaymentBundle(input);
      return {
        ...transferSummary(report, pins),
        bundleSha256: report.bundleSha256,
        auditSha256: report.auditSha256,
        auditSignature: report.auditSignature,
        issuedAt: report.issuedAt,
        referenceChecked: report.referenceChecked,
        ...(report.referenceChecked && {
          referenceSha256: report.referenceSha256,
          referenceDigestChecked: report.referenceDigestChecked,
          referenceIdenticalBytes: report.referenceIdenticalBytes,
        }),
        independentSourcesVerified: report.independentSourcesVerified,
      };
    } catch {
      throw Error("Could not verify the pinned public payment audit.");
    }
  };
}
