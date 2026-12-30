#!/usr/bin/env node
import { constants, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { saveFinalityCheckpoint } from "../src/capsules/finality-files.js";
import { parseProjectJson } from "./project-json.mjs";
import { readPacket } from "./vote-input.mjs";

const auditLimit = 64 * 1024;
const recordLimit = 5 * 1024 * 1024;
const bundleLimit = 8 * 1024 * 1024;
const help = {
  usage: [
    "qavvi-public-payment inspect SIGNATURE",
    "qavvi-public-payment audit SIGNATURE NEWFILE",
    "qavvi-public-payment verify SIGNATURE FILE",
    "qavvi-public-payment capture SIGNATURE NEW_FILE",
    "qavvi-public-payment replay SIGNATURE FILE [--sha256 HEX [--vm]]",
    "qavvi-public-payment compare SIGNATURE FILE REFERENCE [--sha256 HEX --reference-sha256 HEX [--vm]]",
    "qavvi-public-payment bundle SIGNATURE RECORD AUDIT NEWFILE",
    "qavvi-public-payment verify-bundle SIGNATURE FILE --sha256 HEX [--reference FILE [--reference-sha256 HEX]]",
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
    "Check a saved record offline against an independently obtained signature. Optionally check its exact bytes with a trusted lowercase SHA-256 digest. After the digest, --vm also runs the signed v0 transfer in LiteSVM using recorded balances. Local execution cannot verify historical state or finality.",
  compare:
    "Compare two local records offline against the same independently obtained signature. Supply both file digests in order or neither. After both digests, --vm runs the transfer once in LiteSVM only if the records agree. Disagreement reports the differences and exits 1 without VM execution. Agreement does not prove consensus.",
  bundle:
    "Check a saved record and public audit together. Fetch fresh Intel collateral, save a new bundle and keep its SHA-256 separately.",
  "verify-bundle":
    "Check the bundle offline with an independently obtained signature and trusted lowercase SHA-256 digest. Intel collateral must still be valid. An optional reference record must agree. Use --reference-sha256 to also check its exact bytes. This does not prove consensus or authorize credit.",
  order:
    "For replay, compare and verify-bundle, append --expect-sender ADDRESS --expect-recipient ADDRESS --expect-lamports DECIMAL to check an independently approved order. Supply all three flags in this order after any file digests. Use a positive whole number of lamports without leading zeros. Require solTransferMatched to be true. A match does not authorize credit.",
  window:
    "After the complete order, optionally append --first-slot N --last-slot N. Use positive safe decimal integers without leading zeros. Both endpoints count. Require reportedSlotInWindow to be true and, for compare, matches to be true. The window checks the RPC-reported transfer slot.",
  files:
    "Use regular UTF-8 JSON files in a trusted local directory. Each audit is limited to 64 KiB, each record to 5 MiB and each bundle to 8 MiB. Existing files are never replaced. Never supply keys, passphrases or private recovery files.",
  scope:
    "Inspect, audit, verify and capture require network access. Bundle uses the network only for Intel collateral. Replay, compare and verify-bundle run offline. These commands cannot sign or submit transactions.",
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
  if (command === "compare") {
    if (!validPath(args[1])) return false;
    return args.length === 2 || (
      (args.length === 6 || (args.length === 7 && args[6] === "--vm")) &&
      args[2] === "--sha256" && /^[0-9a-f]{64}$/.test(args[3]) &&
      args[4] === "--reference-sha256" && /^[0-9a-f]{64}$/.test(args[5])
    );
  }
  if (command === "bundle")
    return args.length === 3 && validPath(args[1]) && validPath(args[2]);
  if (args.length === 1)
    return ["audit", "verify", "capture", "replay"].includes(command);
  if (args[1] !== "--sha256" || !/^[0-9a-f]{64}$/.test(args[2])) return false;
  if (command === "replay") return args.length === 3 || (args.length === 4 && args[3] === "--vm");
  if (command !== "verify-bundle") return false;
  if (args.length === 3) return true;
  if (args[3] !== "--reference" || !validPath(args[4])) return false;
  return (
    args.length === 5 ||
    (args.length === 7 && args[5] === "--reference-sha256" && /^[0-9a-f]{64}$/.test(args[6]))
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

// Preserve exact file bytes for the SDK's digest and encoding checks.
function readRecord(path) {
  failure = "Could not read a public payment record within the 5 MiB limit.";
  return readPacket(localFile(path, false), recordLimit);
}

function readAudit(path) {
  failure = "Could not read a public audit file within the 64 KiB limit.";
  return readPacket(localFile(path, false), auditLimit);
}

async function save(file, snapshot, limit, kind) {
  if (Buffer.byteLength(JSON.stringify(snapshot)) > limit) throw Error();
  failure = `Could not save the public ${kind}. Existing files are never replaced.`;
  const sha256 = await saveFinalityCheckpoint(file, snapshot);
  return { saved: true, sha256 };
}

async function replayInVm(input) {
  const { comparePublicPaymentEvidence, replayPublicPaymentEvidence } =
    await import("../src/capsules/public-record.js");
  const paired = Object.hasOwn(input, "reference");
  const { summary, transaction } = paired
    ? comparePublicPaymentEvidence(input)
    : replayPublicPaymentEvidence(input);
  const record = paired ? summary.record : summary;
  if (record.digestChecked !== true || record.recordSha256 !== input.expectedSha256 ||
      (input.expectedSolTransfer && summary.solTransferMatched !== true)) throw Error();
  if (paired) {
    if (summary.reference.digestChecked !== true ||
        summary.reference.recordSha256 !== input.expectedReferenceSha256) throw Error();
    if (summary.matches === false) return summary;
    if (summary.matches !== true) throw Error();
  }

  failure = "Could not reproduce the payment in LiteSVM. Check the record and optional packages litesvm@1.6.4 and @solana/kit@8.7.0.";
  const { signedBytesFromRecord } = await import("../src/capsules/readiness-execution.js");
  const { replayReadinessVm } = await import("./readiness-vm.mjs");
  const vm = await replayReadinessVm(signedBytesFromRecord(transaction), transaction);
  // The general readiness tool also supports translated transactions. Only
  // the original wallet-signed wire qualifies for public payment replay.
  if (vm.method !== "original" || vm.format !== "v0" || vm.transactionId !== input.expectedSignature ||
      vm.originalSignaturesVerified !== true || vm.vmSignatureVerification !== true ||
      vm.balancesMatch !== true) throw Error();
  return { ...summary, vm };
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help")
    return console.log(JSON.stringify(help, null, 2));

  process.exitCode = 2;
  let paymentSlotWindow;
  if (args.at(-4) === "--first-slot") {
    const [, first, lastFlag, last] = args.splice(-4);
    if (lastFlag !== "--last-slot" ||
        ![first, last].every((n) => /^[1-9][0-9]{0,15}$/.test(n) && Number.isSafeInteger(Number(n))) ||
        Number(first) > Number(last)) throw Error();
    paymentSlotWindow = { firstSlot: Number(first), lastSlot: Number(last) };
  }
  let expectedSolTransfer;
  if (args.at(-6) === "--expect-sender") {
    const [, sender, recipientFlag, recipient, lamportsFlag, lamports] = args.splice(-6);
    if (
      !["replay", "compare", "verify-bundle"].includes(args[0]) ||
      recipientFlag !== "--expect-recipient" || lamportsFlag !== "--expect-lamports" ||
      [sender, recipient, lamports].some((value) => value.startsWith("--"))
    ) throw Error();
    expectedSolTransfer = { sender, recipient, lamports };
  }
  if ((paymentSlotWindow && !expectedSolTransfer) || !validArguments(args)) throw Error();
  const [command, signature, path, ...options] = args;

  process.exitCode = 1;
  failure = "Could not load the public payment verifier.";
  const {
    inspectPublicPayment,
    createPublicPaymentAudit,
    verifyPublicPaymentAudit,
    capturePublicPaymentRecord,
    replayPublicPaymentRecord,
    comparePublicPaymentRecords,
    createPublicPaymentBundle,
    verifyPublicPaymentBundle,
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
    report = capture
      ? await save(file, snapshot, recordLimit, "record")
      : await save(file, snapshot, auditLimit, "audit");
  } else if (command === "verify") {
    const audit = parseProjectJson(readAudit(path), auditLimit);
    failure =
      "Could not verify the public audit against the supplied signature and mainnet.";
    report = await verifyPublicPaymentAudit({
      expectedSignature: signature,
      audit,
    });
  } else if (command === "bundle") {
    const [auditPath, outputPath] = options;
    failure = "Choose a new file in a trusted local directory.";
    const file = localFile(outputPath, true);
    const record = readRecord(path);
    const audit = readAudit(auditPath);
    failure = "Could not create the public payment bundle.";
    const bundle = await createPublicPaymentBundle({
      expectedSignature: signature,
      record,
      audit,
    });
    report = await save(file, bundle, bundleLimit, "payment bundle");
  } else if (command === "verify-bundle") {
    const [, expectedSha256, , referencePath, , expectedReferenceSha256] = options;
    failure = "Could not read a public payment bundle within the 8 MiB limit.";
    const bundle = readPacket(localFile(path, false), bundleLimit);
    const input = { expectedSignature: signature, bundle, expectedSha256 };
    if (expectedSolTransfer) input.expectedSolTransfer = expectedSolTransfer;
    if (paymentSlotWindow) input.paymentSlotWindow = paymentSlotWindow;
    if (referencePath !== undefined) input.reference = readRecord(referencePath);
    if (expectedReferenceSha256 !== undefined)
      input.expectedReferenceSha256 = expectedReferenceSha256;
    failure = "Could not verify the public payment bundle.";
    report = await verifyPublicPaymentBundle(input);
  } else {
    const record = readRecord(path);
    const input = { expectedSignature: signature, record };
    if (expectedSolTransfer) input.expectedSolTransfer = expectedSolTransfer;
    if (paymentSlotWindow) input.paymentSlotWindow = paymentSlotWindow;
    if (command === "compare") {
      input.reference = readRecord(options[0]);
      if (options.length > 1) {
        input.expectedSha256 = options[2];
        input.expectedReferenceSha256 = options[4];
      }
      failure = "Could not compare the public payment records.";
      report = options[5] === "--vm" ? await replayInVm(input) : comparePublicPaymentRecords(input);
    } else {
      const [, expectedSha256, vmFlag] = options;
      failure = "Could not replay the public payment record.";
      if (expectedSha256 !== undefined) input.expectedSha256 = expectedSha256;
      report = vmFlag === "--vm" ? await replayInVm(input) : replayPublicPaymentRecord(input);
    }
  }
  if (expectedSolTransfer && (!Object.hasOwn(report, "solTransferMatched") || report.solTransferMatched !== true))
    throw Error();
  // Keep comparison diagnostics on disagreement, but never accept a verifier
  // that ignores the window and returns only a signed order match.
  if (paymentSlotWindow && report.matches !== false &&
      (!Object.hasOwn(report, "reportedSlotInWindow") || report.reportedSlotInWindow !== true))
    throw Error();
  console.log(JSON.stringify(report));
  process.exitCode = report.matches === false ? 1 : 0;
}

main(process.argv.slice(2)).catch(() => console.error(failure));
