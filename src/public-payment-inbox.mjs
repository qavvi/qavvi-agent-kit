import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { readPacket, readVoteJson } from "../cli/vote-input.mjs";
import { replayPublicPaymentRecord } from "./capsules/public-record.js";
import { decodeSignature } from "./capsules/public-transfer.js";

const signature = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,88}$/);
export const publicPaymentInput = z.strictObject(
  { signature },
  { error: "Expected only a public transaction signature." },
);
const manifest = z.array(z.strictObject({
  signature,
  recordSha256: z.string().regex(/^[0-9a-f]{64}$/),
})).nonempty();

function directoryId(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw Error();
  return `${stat.dev}:${stat.ino}`;
}

export function createPublicPaymentReader(directory) {
  const approved = new Map();
  let root, identity;
  try {
    if (!isAbsolute(directory)) throw Error();
    root = resolve(directory);
    identity = directoryId(root);
    const pins = readVoteJson(join(root, "pins.json"), 64 * 1024);
    for (const { signature, recordSha256 } of manifest.parse(pins)) {
      decodeSignature(signature);
      if (approved.has(signature)) throw Error();
      approved.set(signature, recordSha256);
    }
  } catch {
    throw Error("Invalid public payment inbox or pins.");
  }

  return ({ signature }) => {
    try {
      // The operator's digest selects the file. Keep pins fixed until restart,
      // but check the original bytes again on every call.
      const expectedSha256 = approved.get(signature);
      if (!expectedSha256 || directoryId(root) !== identity) throw Error();
      const record = readPacket(join(root, expectedSha256 + ".json"), 5 * 1024 * 1024);
      const report = replayPublicPaymentRecord({
        expectedSignature: signature, expectedSha256, record,
      });
      // Return only verified details and the scope of the RPC observation.
      // Omit account addresses, raw balances and the full signature list.
      return {
        scope: report.scope,
        network: report.network,
        recordSha256: report.recordSha256,
        digestChecked: report.digestChecked,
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
    } catch {
      throw Error("Could not replay the pinned public payment record.");
    }
  };
}
