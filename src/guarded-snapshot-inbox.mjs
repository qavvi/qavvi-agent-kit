import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { verifyPurchaseSnapshotFiles } from "../cli/guarded-report.mjs";
import { readVoteJson } from "../cli/vote-input.mjs";

const digest = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]{64}$/);
export const guardOrderInput = z.strictObject({ orderSha256: digest });
const approvals = z
  .array(
    z.strictObject({
      orderSha256: digest,
      resultSha256: digest,
      snapshotSha256: digest,
      programSha256: digest,
    }),
  )
  .nonempty();

function directoryId(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw Error();
  return `${stat.dev}:${stat.ino}`;
}

// Only the operator can set pins. Load the complete, bounded manifest once
// so an evidence refresh cannot replace the expected hashes mid-session.
export function createPurchaseSnapshotReader(directory) {
  const approved = new Map();
  let root, identity;
  try {
    if (!isAbsolute(directory)) throw Error();
    root = resolve(directory);
    identity = directoryId(root);
    const manifest = readVoteJson(join(root, "pins.json"), 65536);
    for (const pins of approvals.parse(manifest)) {
      if (approved.has(pins.orderSha256)) throw Error();
      approved.set(pins.orderSha256, pins);
    }
  } catch {
    throw Error("Invalid Launch Guard snapshot inbox or pins.");
  }

  return ({ orderSha256 }) => {
    try {
      const pins = approved.get(orderSha256);
      if (!pins || directoryId(root) !== identity) throw Error();
      const base = join(root, pins.orderSha256);
      const report = verifyPurchaseSnapshotFiles(
        base + ".order.json",
        base + ".result.json",
        pins.orderSha256,
        base + ".snapshot.json",
        pins.snapshotSha256,
        pins.programSha256,
      );
      // Compare the bytes the CLI verifier actually read, without reopening.
      if (report.resultSha256 !== pins.resultSha256) throw Error();
      return report;
    } catch {
      throw Error("Could not verify the local guarded purchase snapshot.");
    }
  };
}
