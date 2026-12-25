#!/usr/bin/env node
import { constants } from "node:fs";
import { parseArgs } from "node:util";
import { readPacket } from "./vote-input.mjs";
import { saveFinalityCheckpoint } from "../src/capsules/finality-files.js";

const help = {
  usage:
    "node cli/project-history.mjs file.json --mint MINT [--creator ADDRESS] [--key SHA256] [--checkpoint pin.json] [--save-checkpoint NEWFILE | --require-unchanged]",
  scope:
    "Verify a local Qavvi history export offline. Signatures cannot prove completeness, on-chain execution or token safety.",
  pins: "Supply the expected mint independently. Optional pins check the creator wallet and the initial project key's SHA-256 fingerprint. Never pass a private key.",
  checkpoint:
    "Compare with a trusted checkpoint using --checkpoint. Use --save-checkpoint to create a new file in a trusted local directory. Existing files are never replaced.",
  ci: "With --require-unchanged, --checkpoint is required and --save-checkpoint is forbidden. Only unchanged exits 0. Prints the decision and counts only.",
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
      "save-checkpoint": string,
      "require-unchanged": { type: "boolean" },
    },
  });
  if (
    positionals.length !== 1 ||
    !positionals[0] ||
    !values.mint ||
    (values["require-unchanged"] &&
      (!values.checkpoint || values["save-checkpoint"])) ||
    !Object.values(values).every(Boolean) ||
    tokens.length !== Object.keys(values).length + 1
  )
    throw Error();
  return { file: positionals[0], ...values };
}

function readJson(file, limit) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(readPacket(file, limit));
  // A 32 MiB file could otherwise expand to millions of tiny arrays. The
  // export has at most 4096 shallow signed rows. Bound structural elements
  // and whitespace splits before allocating the parsed object graph.
  let budget = 1_000_000;
  let depth = 0;
  let quoted = false;
  let start = 0;
  let compact = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') quoted = !quoted;
    else if (quoted) {
      if (c === "\\") i++;
    } else if (c === "{" || c === "[") {
      if (++depth > 32) throw Error();
      budget--;
    } else if (c === "}" || c === "]") depth--;
    else if (c === ",") budget--;
    else if (c === " " || c === "\t" || c === "\n" || c === "\r") {
      if (start < i) {
        budget--;
        compact += text.slice(start, i);
      }
      start = i + 1;
    }
    if (budget < 0) throw Error();
  }
  compact += text.slice(start);
  // Compare with the browser's JSON encoding, allowing pretty printing.
  // This rejects duplicate fields and numbers that lose precision in JS.
  const data = JSON.parse(text);
  if (
    !data ||
    typeof data !== "object" ||
    Array.isArray(data) ||
    JSON.stringify(data) !== compact
  )
    throw Error();
  return data;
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
    pins.checkpoint = readJson(opts.checkpoint, 4096);
  }
  failure = "Could not read the local project history.";
  const bundle = readJson(opts.file, 32 * 1024 * 1024);
  failure = "Could not load the local verifier. Check the kit installation.";
  const { verifyProjectHistory, checkProjectHistoryPin } = await import(
    "../src/project-history.mjs"
  );
  failure = "Could not verify the project history against the supplied pins.";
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
