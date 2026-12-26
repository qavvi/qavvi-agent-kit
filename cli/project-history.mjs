#!/usr/bin/env node
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { parseArgs } from "node:util";
import {
  maxCheckpointBytes,
  maxHistoryBytes,
  parseProjectJson,
} from "./project-json.mjs";
import { readPacket } from "./vote-input.mjs";
import { saveFinalityCheckpoint } from "../src/capsules/finality-files.js";

const maxObservationBytes = 256 * 1024;

const help = {
  usage:
    "node cli/project-history.mjs file.json --mint MINT [--creator ADDRESS] [--key SHA256] [--checkpoint pin.json] [--save-checkpoint NEWFILE | --require-unchanged | --reference ORIGINAL.json | --authority-file SNAPSHOT.json --authority-sha256 HEX --minimum-slot SLOT [--require-signed-split]]",
  scope:
    "Verify a local Qavvi history export offline. Signatures cannot prove completeness, on-chain execution or token safety.",
  pins: "Supply the expected mint independently. Optional pins check the creator wallet and the initial project key's SHA-256 fingerprint. Never pass a private key.",
  checkpoint:
    "Compare with a trusted checkpoint using --checkpoint. A diverged report lists the conflicting field names in conflictFields. Use --save-checkpoint to create a new file in a trusted local directory. Existing files are never replaced.",
  ci: "With --require-unchanged, --checkpoint is required and --save-checkpoint is forbidden. Only unchanged exits 0. Prints the decision and counts only.",
  reference:
    "Use --reference ORIGINAL.json with --checkpoint to compare file.json with the signed export at that exact checkpoint. Only unchanged signed records exit 0. For a shared launch, launchClaims compares unsigned slots, fees and sponsored balance changes without verifying execution or changing the exit code. Cannot combine with --save-checkpoint or --require-unchanged.",
  authority:
    "Use --authority-file with an exact --checkpoint, independently trusted --authority-sha256 of the original bytes and a positive --minimum-slot. Up to 50 ordered account pairs in 256 KiB. By default exit 0 requires a creator match at the archived slot and a match for any declared split. No network, saves or proof of present control, consensus, execution or payout.",
  allocation:
    "With --authority-file, --require-signed-split selects the allocation check instead of the creator check. Exit 0 requires a signed 90/10 split matching the linked configuration with revoked admin at that slot. Read allowed for the decision. status still describes the creator.",
  limits:
    "Use the original UTF-8 JSON export or a pretty-printed copy. Regular files only, up to 32 MiB for exports and 4 KiB for checkpoints.",
  exits:
    "By default, exit 0 for baseline, unchanged or advanced. Exit 1 for a blocked or failed check and 2 for invalid arguments.",
};

function options(args) {
  const string = { type: "string" };
  const { values, positionals, tokens } = parseArgs({
    args,
    allowPositionals: true,
    tokens: true,
    options: {
      mint: string,
      creator: string,
      key: string,
      checkpoint: string,
      reference: string,
      "authority-file": string,
      "authority-sha256": string,
      "minimum-slot": string,
      "require-signed-split": { type: "boolean" },
      "save-checkpoint": string,
      "require-unchanged": { type: "boolean" },
    },
  });
  if (
    positionals.length !== 1 ||
    !positionals[0] ||
    !values.mint ||
    ((values["require-unchanged"] || values.reference) &&
      (!values.checkpoint || values["save-checkpoint"])) ||
    (values.reference && values["require-unchanged"]) ||
    !Object.values(values).every(Boolean) ||
    tokens.length !== Object.keys(values).length + 1
  )
    throw Error();
  const digest = values["authority-sha256"];
  const floor = values["minimum-slot"];
  const authority =
    values["authority-file"] ||
    digest ||
    floor ||
    values["require-signed-split"];
  if (
    authority &&
    (!values["authority-file"] ||
      !values.checkpoint ||
      values["save-checkpoint"] ||
      values["require-unchanged"] ||
      values.reference ||
      !/^[0-9a-f]{64}$/.test(digest) ||
      !/^[1-9][0-9]{0,15}$/.test(floor) ||
      !Number.isSafeInteger(Number(floor)))
  )
    throw Error();
  if (values.reference || authority) {
    for (const value of [...positionals, ...Object.values(values)])
      if (typeof value === "string" && !value.trim()) throw Error();
  }
  return { file: positionals[0], ...values };
}

function readBytes(file, limit) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
  return readPacket(file, limit);
}

function readJson(file, limit) {
  return parseProjectJson(readBytes(file, limit), limit);
}

// Hash and parse the same bounded read. Keep the original slot and select
// both values by index from one response. Never re-sort or join snapshots.
async function readObservation(opts, [curve, sharing]) {
  const { address, fields } = await import("../src/capsules/wire.js");
  const bytes = readBytes(opts["authority-file"], maxObservationBytes);
  if (
    createHash("sha256").update(bytes).digest("hex") !==
    opts["authority-sha256"]
  )
    throw Error();
  const { genesisHash, addresses, accounts } = fields(
    parseProjectJson(bytes, maxObservationBytes),
    ["genesisHash", "addresses", "accounts"],
  );
  const { context, value } = accounts;
  if (
    !Array.isArray(addresses) ||
    !Array.isArray(value) ||
    addresses.length !== value.length ||
    !addresses.length ||
    addresses.length > 100 ||
    addresses.length % 2 ||
    new Set(addresses.map(address)).size !== addresses.length
  )
    throw Error();
  for (const [i, account] of value.entries()) {
    if (account === null) continue;
    if (
      typeof account !== "object" ||
      Array.isArray(account) ||
      (Object.hasOwn(account, "pubkey") && account.pubkey !== addresses[i])
    )
      throw Error();
  }
  const i = addresses.indexOf(curve);
  if (i < 0 || i % 2 || addresses[i + 1] !== sharing) throw Error();
  return {
    genesisHash,
    addresses: addresses.slice(i, i + 2),
    accounts: { context, value: value.slice(i, i + 2) },
  };
}

let failure = "Invalid arguments. See node cli/project-history.mjs --help.";
async function main(args) {
  if (args.length === 1 && args[0] === "--help")
    return console.log(JSON.stringify(help, null, 2));

  process.exitCode = 2;
  const opts = options(args);
  process.exitCode = 1;
  const pins = { expectedMint: opts.mint };
  if (opts.creator) pins.expectedCreator = opts.creator;
  if (opts.key) pins.initialFingerprint = opts.key;
  if (opts.checkpoint) {
    failure = "Could not read the local checkpoint.";
    pins.checkpoint = readJson(opts.checkpoint, maxCheckpointBytes);
  }
  let reference;
  if (opts.reference) {
    failure = "Could not read the local reference history.";
    reference = readJson(opts.reference, maxHistoryBytes);
  }
  failure = "Could not read the local project history.";
  const bundle = readJson(opts.file, maxHistoryBytes);
  failure = "Could not load the local verifier. Check the kit installation.";
  const {
    verifyProjectHistory,
    checkProjectHistoryPin,
    compareProjectHistories,
    compareProjectAuthorityObservation,
    projectAuthorityAccounts,
  } = await import("../src/project-history.mjs");
  if (opts["authority-file"]) {
    failure =
      "Could not verify the archived authority observation against the supplied pins.";
    const evidence = await readObservation(
      opts,
      projectAuthorityAccounts(opts.mint),
    );
    const minimumSlot = Number(opts["minimum-slot"]);
    const result = compareProjectAuthorityObservation(
      bundle,
      pins,
      evidence,
      minimumSlot,
    );
    const { history, slot, status, role, reason, signedSplitStatus } = result;
    if (history.status !== "unchanged") throw Error();
    // A matching allocation requires a revoked admin. Keep the archived
    // creator finding intact even when the allocation alone is required.
    const splitOnly = opts["require-signed-split"];
    const allowed = splitOnly
      ? signedSplitStatus === "match"
      : status === "match" &&
        ["match", "not-declared"].includes(signedSplitStatus);
    console.log(
      JSON.stringify({
        source: "archived-rpc",
        ...(splitOnly && { policy: "signed-split", allowed }),
        mint: history.mint,
        headHash: history.checkpoint.headHash,
        observationSha256: opts["authority-sha256"],
        minimumSlot,
        slot,
        status,
        role,
        reason,
        signedSplitStatus,
        signaturesVerified: history.signaturesVerified,
        consensusVerified: result.consensusVerified,
        currentAuthorityVerified: false,
        launchExecutionVerified: false,
        settlementVerified: false,
      }),
    );
    if (allowed) process.exitCode = 0;
    return;
  }
  failure = "Could not verify the project history against the supplied pins.";
  if (opts.reference) {
    const comparison = compareProjectHistories(reference, bundle, pins);
    console.log(JSON.stringify(comparison));
    if (comparison.status === "unchanged") process.exitCode = 0;
    return;
  }
  if (opts["require-unchanged"]) {
    const decision = checkProjectHistoryPin(bundle, pins);
    console.log(JSON.stringify(decision));
    if (decision.allowed) process.exitCode = 0;
    return;
  }
  const report = verifyProjectHistory(bundle, pins);
  const accepted = ["baseline", "unchanged", "advanced"].includes(
    report.status,
  );
  if (accepted && opts["save-checkpoint"]) {
    failure =
      "Could not save the checkpoint. Choose a new file in a trusted local directory.";
    await saveFinalityCheckpoint(opts["save-checkpoint"], report.checkpoint);
  }
  console.log(JSON.stringify(report));
  if (accepted) process.exitCode = 0;
}

main(process.argv.slice(2)).catch(() => console.error(failure));
