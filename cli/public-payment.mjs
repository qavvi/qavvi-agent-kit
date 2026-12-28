#!/usr/bin/env node
import { constants, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { saveFinalityCheckpoint } from "../src/capsules/finality-files.js";
import { parseProjectJson } from "./project-json.mjs";
import { readPacket } from "./vote-input.mjs";

const auditLimit = 64 * 1024;
const recordLimit = 5 * 1024 * 1024;
const help = {
  usage: [
    "qavvi-public-payment inspect SIGNATURE",
    "qavvi-public-payment audit SIGNATURE NEWFILE",
    "qavvi-public-payment verify SIGNATURE FILE",
    "qavvi-public-payment capture SIGNATURE NEW_FILE",
    "qavvi-public-payment replay SIGNATURE FILE [--sha256 HEX]",
    "qavvi-public-payment compare SIGNATURE FILE REFERENCE",
  ],
  inspect:
    "Check a finalized mainnet v0 SOL transfer, its wallet signature, balances and position in the block. Solana RPC supplies finality.",
  audit:
    "Request a new hardware audit of the completed transfer and save the public result. This cannot establish a review before signing.",
  verify:
    "Recheck a local public audit against mainnet and the transaction signature you obtained independently.",
  capture:
    "Save a public payment record from mainnet RPC and print its SHA-256. Keep the digest separately.",
  replay:
    "Check a saved record offline against an independently obtained signature. Optionally check its exact bytes with a trusted lowercase SHA-256 digest.",
  compare:
    "Compare two local records offline against the same independently obtained signature. Agreement does not prove consensus.",
  files:
    "Use regular UTF-8 JSON files in a trusted local directory. Each audit is limited to 64 KiB and each record to 5 MiB. Existing files are never replaced. Never supply keys, passphrases or private recovery files.",
  scope:
    "Inspect, audit, verify and capture require network access. Replay and compare run offline. These commands cannot sign or submit transactions.",
  exits: "Exit 0 on success, 1 on failure or mismatch, or 2 for invalid arguments.",
};

function validPath(path) {
  return (
    path?.trim() &&
    !/^(-|[a-z][a-z0-9+.-]*:)/i.test(path) &&
    !path.endsWith("/") &&
    ![".", ".."].includes(basename(path))
  );
}

function validArguments([command, signature, ...args]) {
  if (!/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature)) return false;
  if (command === "inspect") return args.length === 0;
  if (!validPath(args[0])) return false;
  if (command === "compare") return args.length === 2 && validPath(args[1]);
  if (command === "replay" && args.length === 3)
    return args[1] === "--sha256" && /^[0-9a-f]{64}$/.test(args[2]);
  return (
    args.length === 1 &&
    ["audit", "verify", "capture", "replay"].includes(command)
  );
}

function localFile(path, creating) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
  let file = resolve(path);
  // Use the same OS-owned directory aliases as the atomic writer.
  if (process.platform === "darwin" && /^\/(tmp|var)\//.test(file))
    file = "/private" + file;
  if (realpathSync(dirname(file)) !== dirname(file)) throw Error();
  const stat = lstatSync(file, { throwIfNoEntry: false });
  // Reject an occupied destination before requesting any network work.
  // The exclusive writer enforces the same condition at publication time.
  if (creating ? stat !== undefined : !stat?.isFile()) throw Error();
  return file;
}

let failure = "Invalid arguments. See qavvi-public-payment --help.";
async function main(args) {
  if (args.length === 1 && args[0] === "--help")
    return console.log(JSON.stringify(help, null, 2));

  process.exitCode = 2;
  if (!validArguments(args)) throw Error();
  const [command, signature, path, referencePath, expectedSha256] = args;

  process.exitCode = 1;
  failure = "Could not load the public payment verifier.";
  const {
    inspectPublicPayment,
    createPublicPaymentAudit,
    verifyPublicPaymentAudit,
    capturePublicPaymentRecord,
    replayPublicPaymentRecord,
    comparePublicPaymentRecords,
  } = await import("../src/capsules/public-payment.js");

  let report;
  if (command === "inspect") {
    failure = "Could not confirm the finalized SOL transfer and block.";
    report = await inspectPublicPayment({ signature });
  } else if (command === "audit" || command === "capture") {
    failure = "Choose a new file in a trusted local directory.";
    const file = localFile(path, true);
    const capture = command === "capture";
    failure = capture
      ? "Could not capture the public payment record."
      : "Could not complete the public hardware audit.";
    const snapshot = capture
      ? await capturePublicPaymentRecord({ signature })
      : await createPublicPaymentAudit({ signature });
    const limit = capture ? recordLimit : auditLimit;
    if (Buffer.byteLength(JSON.stringify(snapshot)) > limit) throw Error();
    failure = capture
      ? "Could not save the public record. Existing files are never replaced."
      : "Could not save the public audit. Existing files are never replaced.";
    const sha256 = await saveFinalityCheckpoint(file, snapshot);
    report = { saved: true, sha256 };
  } else if (command === "verify") {
    failure = "Could not read a public audit file within the 64 KiB limit.";
    const audit = parseProjectJson(
      readPacket(localFile(path, false), auditLimit),
      auditLimit,
    );
    failure =
      "Could not verify the public audit against the supplied signature and mainnet.";
    report = await verifyPublicPaymentAudit({
      expectedSignature: signature,
      audit,
    });
  } else {
    failure = "Could not read a public payment record within the 5 MiB limit.";
    // Preserve exact file bytes for the SDK's digest and encoding checks.
    const record = readPacket(localFile(path, false), recordLimit);
    const input = { expectedSignature: signature, record };
    if (command === "compare") {
      const reference = readPacket(localFile(referencePath, false), recordLimit);
      failure = "Could not compare the public payment records.";
      report = comparePublicPaymentRecords({ ...input, reference });
    } else {
      failure = "Could not replay the public payment record.";
      if (expectedSha256 !== undefined) input.expectedSha256 = expectedSha256;
      report = replayPublicPaymentRecord(input);
    }
  }
  console.log(JSON.stringify(report));
  process.exitCode = report.matches === false ? 1 : 0;
}

main(process.argv.slice(2)).catch(() => console.error(failure));
