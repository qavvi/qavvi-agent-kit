#!/usr/bin/env node
import { constants, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { saveFinalityCheckpoint } from "../src/capsules/finality-files.js";
import { parseProjectJson } from "./project-json.mjs";
import { readPacket } from "./vote-input.mjs";

const limit = 65536;
const help = {
  usage: [
    "qavvi-public-payment inspect SIGNATURE",
    "qavvi-public-payment audit SIGNATURE NEWFILE",
    "qavvi-public-payment verify SIGNATURE FILE",
  ],
  inspect:
    "Check a finalized mainnet v0 SOL transfer, its wallet signature, balances and position in the block. Solana RPC supplies finality.",
  audit:
    "Request a new hardware audit of the completed transfer and save the public result. This cannot establish a review before signing.",
  verify:
    "Recheck a local public audit against mainnet and the transaction signature you obtained independently.",
  files:
    "Use a regular UTF-8 JSON file up to 64 KiB in a trusted local directory. Existing files are never replaced. Never supply keys, passphrases or private recovery files.",
  scope:
    "Requires network access. These commands cannot sign or submit transactions.",
  exits: "Exit 0 on success, 1 on failure, or 2 for invalid arguments.",
};

function localFile(path, creating) {
  if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
  let file = resolve(path);
  // Use the same OS-owned directory aliases as the atomic writer.
  if (process.platform === "darwin" && /^\/(tmp|var)\//.test(file))
    file = "/private" + file;
  if (realpathSync(dirname(file)) !== dirname(file)) throw Error();
  const stat = lstatSync(file, { throwIfNoEntry: false });
  // Reject an occupied destination before requesting any hardware work.
  // The exclusive writer enforces the same condition at publication time.
  if (creating ? stat !== undefined : !stat?.isFile()) throw Error();
  return file;
}

let failure = "Invalid arguments. See qavvi-public-payment --help.";
async function main(args) {
  if (args.length === 1 && args[0] === "--help")
    return console.log(JSON.stringify(help, null, 2));

  process.exitCode = 2;
  const [command, signature, path] = args;
  const inspect = command === "inspect";
  const creating = command === "audit";
  if (
    (!inspect && !creating && command !== "verify") ||
    args.length !== (inspect ? 2 : 3) ||
    !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(signature) ||
    (!inspect &&
      (!path.trim() ||
        /^(-|[a-z][a-z0-9+.-]*:)/i.test(path) ||
        path.endsWith("/") ||
        [".", ".."].includes(basename(path))))
  )
    throw Error();

  process.exitCode = 1;
  failure = "Could not load the public payment verifier.";
  const {
    inspectPublicPayment,
    createPublicPaymentAudit,
    verifyPublicPaymentAudit,
  } = await import("../src/capsules/public-payment.js");

  let report;
  if (inspect) {
    failure = "Could not confirm the finalized SOL transfer and block.";
    report = await inspectPublicPayment({ signature });
  } else if (creating) {
    failure = "Choose a new file in a trusted local directory.";
    const file = localFile(path, true);
    failure = "Could not complete the public hardware audit.";
    const audit = await createPublicPaymentAudit({ signature });
    if (Buffer.byteLength(JSON.stringify(audit)) > limit) throw Error();
    failure =
      "Could not save the public audit. Existing files are never replaced.";
    const sha256 = await saveFinalityCheckpoint(file, audit);
    report = { saved: true, sha256 };
  } else {
    failure = "Could not read a public audit file within the 64 KiB limit.";
    const audit = parseProjectJson(
      readPacket(localFile(path, false), limit),
      limit,
    );
    failure =
      "Could not verify the public audit against the supplied signature and mainnet.";
    report = await verifyPublicPaymentAudit({
      expectedSignature: signature,
      audit,
    });
  }
  console.log(JSON.stringify(report));
  process.exitCode = 0;
}

main(process.argv.slice(2)).catch(() => console.error(failure));
