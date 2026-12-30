import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import {
  createPurchaseReader,
  verifyPurchaseFiles,
  verifyPurchaseSnapshotFiles,
} from "../cli/guarded-report.mjs";
import { readPacket } from "../cli/vote-input.mjs";
import { fields } from "./capsules/wire.js";

const digest = z
  .string()
  .length(64)
  .regex(/^[0-9a-f]{64}$/);
export const guardOrderInput = z.strictObject(
  { orderSha256: digest },
  { error: "Expected only an approved order digest." },
);
const pair = z.strictObject({ orderSha256: digest, resultSha256: digest });
const snapshot = pair.extend({ snapshotSha256: digest, programSha256: digest });
const balancePins = z.array(z.union([pair, snapshot])).nonempty();
const snapshotPins = z.array(snapshot).nonempty();
const balanceError = "Invalid Launch Guard balance inbox or pins.";
const snapshotError = "Invalid Launch Guard snapshot inbox or pins.";

function directoryId(path) {
  const stat = lstatSync(path, { bigint: true });
  if (!stat.isDirectory()) throw Error();
  return `${stat.dev}:${stat.ino}`;
}

// Only the operator can set pins. Load the complete, bounded manifest once
// so an evidence refresh cannot replace the expected hashes mid-session.
function openInbox(directory, schema, pinsSha256) {
  if (!isAbsolute(directory)) throw Error();
  const root = resolve(directory);
  const identity = directoryId(root);
  const path = join(root, "pins.json");
  const expected =
    pinsSha256 === undefined ? undefined : lstatSync(path, { bigint: true });
  const bytes = readPacket(path, 65536, expected);
  if (
    pinsSha256 !== undefined &&
    createHash("sha256").update(bytes).digest("hex") !== pinsSha256
  )
    throw Error();
  // Parse the same bytes we hashed. Only unescaped ASCII keys and digests
  // are valid here, so a round trip also detects duplicate JSON keys.
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes);
  const manifest = JSON.parse(text);
  if (JSON.stringify(manifest) !== text.replace(/[ \n\t\r]+/g, "")) throw Error();
  const approved = new Map();
  for (const pins of schema.parse(manifest)) {
    if (approved.has(pins.orderSha256)) throw Error();
    approved.set(pins.orderSha256, pins);
  }
  return (orderSha256) => {
    const pins = approved.get(orderSha256);
    if (!pins || directoryId(root) !== identity) throw Error();
    return { base: join(root, pins.orderSha256), pins };
  };
}

function openPinnedInbox(config, schema) {
  const { directory, pinsSha256 } = fields(config, ["directory", "pinsSha256"]);
  return openInbox(directory, schema, digest.parse(pinsSha256));
}

// Separate settings keep an older bridge from enabling a standard inbox
// when it does not recognize the operator's manifest digest.
function inboxSetting(standard, directory, pinsSha256, error) {
  if (directory === undefined && pinsSha256 === undefined) return standard;
  if (standard !== undefined || !directory || !pinsSha256) throw Error(error);
  return { directory, pinsSha256 };
}

export function guardInboxFromEnvironment(env) {
  return inboxSetting(
    env.QAVVI_GUARD_INBOX,
    env.QAVVI_GUARD_PINNED_INBOX,
    env.QAVVI_GUARD_PINS_SHA256,
    balanceError,
  );
}

export function guardSnapshotInboxFromEnvironment(env) {
  return inboxSetting(
    env.QAVVI_GUARD_SNAPSHOT_INBOX,
    env.QAVVI_GUARD_PINNED_SNAPSHOT_INBOX,
    env.QAVVI_GUARD_SNAPSHOT_PINS_SHA256,
    snapshotError,
  );
}

export function createGuardBalanceReader(config) {
  if (typeof config === "string") return createPurchaseReader(config);
  let lookup;
  try {
    lookup = openPinnedInbox(config, balancePins);
  } catch {
    throw Error(balanceError);
  }
  return ({ orderSha256 }) => {
    try {
      const { base, pins } = lookup(orderSha256);
      return verifyPurchaseFiles(
        base + ".order.json",
        base + ".result.json",
        pins.orderSha256,
        pins.resultSha256,
      );
    } catch {
      throw Error("Could not verify the local guarded purchase.");
    }
  };
}

export function createPurchaseSnapshotReader(config) {
  let lookup;
  try {
    lookup =
      typeof config === "string"
        ? openInbox(config, snapshotPins)
        : openPinnedInbox(config, snapshotPins);
  } catch {
    throw Error(snapshotError);
  }

  return ({ orderSha256 }) => {
    try {
      const { base, pins } = lookup(orderSha256);
      return verifyPurchaseSnapshotFiles(
        base + ".order.json",
        base + ".result.json",
        pins.orderSha256,
        base + ".snapshot.json",
        pins.snapshotSha256,
        pins.programSha256,
        pins.resultSha256,
      );
    } catch {
      throw Error("Could not verify the local guarded purchase snapshot.");
    }
  };
}
