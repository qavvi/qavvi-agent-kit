import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { readPacket, readVoteJson } from "../cli/vote-input.mjs";
import { replayPublicPaymentRecord } from "./capsules/public-record.js";
import { decodeSignature } from "./capsules/public-transfer.js";

const signature = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const recordLimit = 5 * 1024 * 1024;
export const publicPaymentInput = z.strictObject(
  { signature },
  { error: "Expected only a public transaction signature." },
);
const paymentPins = z.strictObject({ signature, recordSha256: digest });
const auditPins = z.strictObject({
  signature, bundleSha256: digest, referenceSha256: digest.optional(),
});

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
function transferSummary(report) {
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
      const report = replayPublicPaymentRecord({
        expectedSignature: signature, expectedSha256, record,
      });
      return { ...transferSummary(report), digestChecked: report.digestChecked };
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
      if (referenceSha256 !== undefined) {
        // SDK comparison permits a different RPC context slot and formatting.
        // Also bind the exact bytes of this operator-selected reference.
        const reference = readPacket(join(root, referenceSha256 + ".json"), recordLimit);
        if (createHash("sha256").update(reference).digest("hex") !== referenceSha256)
          throw Error();
        input.reference = reference;
      }
      // Load the hardware verifier only for this tool. Recheck the bundle
      // against the local clock every time, with no network or replay fallback.
      const { verifyPublicPaymentBundle } = await import("./capsules/public-bundle.js");
      const report = await verifyPublicPaymentBundle(input);
      return {
        ...transferSummary(report),
        bundleSha256: report.bundleSha256,
        auditSha256: report.auditSha256,
        auditSignature: report.auditSignature,
        issuedAt: report.issuedAt,
        referenceChecked: report.referenceChecked,
        ...(report.referenceChecked && {
          referenceSha256,
          referenceIdenticalBytes: report.recordSha256 === referenceSha256,
        }),
        independentSourcesVerified: report.independentSourcesVerified,
      };
    } catch {
      throw Error("Could not verify the pinned public payment audit.");
    }
  };
}
