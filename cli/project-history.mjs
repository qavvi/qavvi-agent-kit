#!/usr/bin/env node
import { constants } from "node:fs";
import { parseArgs } from "node:util";
import {
  maxCheckpointBytes,
  maxHistoryBytes,
  parseProjectJson,
} from "./project-json.mjs";
import { readPacket } from "./vote-input.mjs";
import { saveFinalityCheckpoint } from "../src/capsules/finality-files.js";

const help = {
  usage:
    "node cli/project-history.mjs file.json --mint MINT [--creator ADDRESS] [--key SHA256] [--checkpoint pin.json] [--save-checkpoint NEWFILE | --require-unchanged | --reference ORIGINAL.json]",
  scope:
    "Verify a local Qavvi history export offline. Signatures cannot prove completeness, on-chain execution or token safety.",
  pins: "Supply the expected mint independently. Optional pins check the creator wallet and the initial project key's SHA-256 fingerprint. Never pass a private key.",
  checkpoint:
    "Compare with a trusted checkpoint using --checkpoint. A diverged report lists the conflicting field names in conflictFields. Use --save-checkpoint to create a new file in a trusted local directory. Existing files are never replaced.",
  ci: "With --require-unchanged, --checkpoint is required and --save-checkpoint is forbidden. Only unchanged exits 0. Prints the decision and counts only.",
  reference:
    "Use --reference ORIGINAL.json with --checkpoint to compare file.json with the signed export at that exact checkpoint. Only unchanged signed records exit 0. For a shared launch, launchClaims compares unsigned slots, fees and sponsored balance changes without verifying execution or changing the exit code. Cannot combine with --save-checkpoint or --require-unchanged.",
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
  if (values.reference) {
    for (const value of [...positionals, ...Object.values(values)])
      if (!value.trim()) throw Error();
  }
  return { file: positionals[0], ...values };
}

function readJson(file, limit) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
  return parseProjectJson(readPacket(file, limit), limit);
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
  } = await import("../src/project-history.mjs");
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
