#!/usr/bin/env node
import { constants, open } from "node:fs/promises";
import { verifySolanaCapsule } from "../src/capsules/solana.js";

import {
  encryptedReviewVersion,
  decryptSolanaReview,
  encryptSolanaReview,
} from "../src/capsules/archive.js";
import {
  verifyDevnetSettlement,
  verifyMainnetSettlement,
} from "../src/capsules/settlement.js";
import {
  paymentRecoveryVersion,
  verifyPaymentRecovery,
} from "../src/capsules/payment-recovery.js";
const actions = [
  "--message",
  "--transaction",
  "--encrypt-to",
  "--devnet-settlement",
  "--mainnet-payment",
];
const usage = [
  "Usage: qavvi-verify-capsule capsule.json --pin <trusted-worker-fingerprint> [--tdx trusted-measurements.json]",
  "       qavvi-verify-capsule private-review.json --pin <trusted-worker-fingerprint> (--message message.bin | --transaction transaction.bin) [--tdx trusted-measurements.json] [--passphrase-file secret]",
  "       qavvi-verify-capsule review.json --pin <pin> --encrypt-to locked.json --passphrase-file secret [--tdx measurements.json]",
  "       qavvi-verify-capsule review.json --pin <pin> --devnet-settlement <signature> [--passphrase-file secret] [--tdx measurements.json]",
  "       qavvi-verify-capsule encrypted.json --mainnet-payment <signature> --passphrase-file secret",
  "       qavvi-verify-capsule --recover-payment payment.json --passphrase-file secret",
  "--mainnet-payment and --recover-payment use release pins, public Intel verification data and the public Solana mainnet RPC.",
  "--devnet-settlement shares the public transaction ID with Solana devnet RPC.",
  "--tdx fetches Intel verification data. Software review comparisons run offline.",
].join("\n");

function options([path, ...args]) {
  if (path === "--recover-payment") {
    const [archive, flag, passFile] = args;
    if (
      args.length !== 3 ||
      !archive ||
      archive.startsWith("--") ||
      flag !== "--passphrase-file" ||
      !passFile ||
      passFile.startsWith("--")
    )
      throw Error(usage);
    return { path: archive, passFile, recover: true };
  }
  const flags = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (
      !["--pin", "--tdx", "--passphrase-file", ...actions].includes(flag) ||
      flags.has(flag) ||
      !value ||
      value.startsWith("--")
    )
      throw Error(usage);
    flags.set(flag, value);
  }
  const workerPin = flags.get("--pin");
  const mainnet = flags.has("--mainnet-payment");
  if (
    !path ||
    path.startsWith("--") ||
    (mainnet
      ? flags.size !== 2 || !flags.has("--passphrase-file")
      : !/^[0-9a-f]{64}$/.test(workerPin)) ||
    actions.filter((name) => flags.has(name)).length > 1 ||
    (flags.has("--encrypt-to") && !flags.has("--passphrase-file"))
  )
    throw Error(usage);
  return {
    path,
    workerPin,
    tdx: flags.get("--tdx"),
    passFile: flags.get("--passphrase-file"),
    destination: flags.get("--encrypt-to"),
    mainnet,
    signature:
      flags.get("--devnet-settlement") ?? flags.get("--mainnet-payment"),
    candidatePath: flags.get("--message") ?? flags.get("--transaction"),
    format: flags.has("--message") ? "message" : "transaction",
  };
}

// An archive can demonstrate a historical match, never authorize a payment
// or establish that the sender satisfied a particular merchant order.
async function verifyWalletPayment(review, expectedSignature, trust) {
  const { paymentTerms } = await import("../src/capsules/payment-terms.js");
  const { sender, recipient, maxLamports } = review.policy;
  paymentTerms(
    Uint8Array.from(atob(review.message), (c) => c.charCodeAt(0)),
    review.challenge,
    sender,
    recipient,
    maxLamports,
  );
  const result = await verifyMainnetSettlement({
    review,
    ...trust,
    expectedSignature,
    maxFeeLamports: "5000",
  });
  if (result.kind !== "sol-transfer" || result.fee !== 5000)
    throw Error("Unexpected Wallet payment.");
  return result;
}

function settlementFailure(error, mainnet) {
  const network = mainnet ? "mainnet" : "devnet";
  if (error.code === "QAVVI_NOT_FINALIZED") {
    process.exitCode = 2;
    throw Error(
      `QAVVI_NOT_FINALIZED: No finalized transaction found on ${network}. Repeat only this read-only check later.`,
    );
  }
  throw Error(
    `${mainnet ? "Mainnet" : "Devnet"} settlement verification failed. Check the encrypted file, passphrase, signed review, wallet signature and RPC record.`,
  );
}

async function main() {
  const {
    path,
    workerPin,
    tdx,
    candidatePath,
    format,
    passFile,
    destination,
    signature,
    mainnet,
    recover,
  } = options(process.argv.slice(2));
  let input = await readJson(path, true);
  if (recover) {
    if (input?.version !== paymentRecoveryVersion)
      throw Error("Expected an encrypted mainnet payment recovery file.");
    const passphrase = await readPassphrase(passFile);
    const result = await verifyPaymentRecovery({
      archive: input,
      passphrase,
    }).catch((error) => settlementFailure(error, true));
    console.log(JSON.stringify(result));
    return;
  }
  const locked = input?.version === encryptedReviewVersion;
  if (locked && destination) throw Error("Review is already encrypted.");
  if (!!passFile !== (locked || !!destination))
    throw Error(
      "Use --passphrase-file only for encrypted reviews or --encrypt-to.",
    );
  if ((candidatePath || destination || signature) && !locked && !input?.capsule)
    throw Error("This action requires a private review JSON file.");
  if (
    !candidatePath &&
    !destination &&
    !signature &&
    (locked || input?.capsule)
  )
    throw Error(
      "A private review requires --message or --transaction, --encrypt-to or --devnet-settlement.",
    );

  let verifyHardware;
  if (tdx) {
    const { createTdxVerifier } = await import("../src/capsules/tdx.js");
    const measurements = await readJson(tdx);
    verifyHardware = createTdxVerifier({ measurements });
  }
  const trust = mainnet
    ? (await import("../src/capsules/payment-trust.js")).paymentTrust()
    : { workerPin, verifyHardware };
  if (passFile) {
    const passphrase = await readPassphrase(passFile);
    if (destination) {
      const archive = await encryptSolanaReview({
        review: input,
        ...trust,
        passphrase,
      }).catch(() => {
        throw Error(
          "Encryption failed. Check the worker pin, review, hardware requirements and passphrase (at least 12 characters).",
        );
      });
      try {
        const out = await open(destination, "wx", 0o600);
        try {
          await out.writeFile(JSON.stringify(archive) + "\n");
        } finally {
          await out.close();
        }
      } catch {
        throw Error(
          "Cannot save encrypted review. Use a new, writable file path.",
        );
      }
      console.log(
        JSON.stringify({
          encrypted: true,
          reviewVerified: true,
          authorizesSigning: false,
        }),
      );
      return;
    }
    input = await decryptSolanaReview({ archive: input, ...trust, passphrase });
  }
  if (signature) {
    const lookup = mainnet
      ? verifyWalletPayment(input, signature, trust)
      : verifyDevnetSettlement({ review: input, ...trust, signature });
    const result = await lookup.catch((error) =>
      settlementFailure(error, mainnet),
    );
    console.log(
      JSON.stringify({
        verified: true,
        scope: mainnet ? "mainnet-payment" : "devnet-settlement",
        kind: result.kind,
        slot: result.slot,
        feeLamports: result.fee,
        hardwareVerified: result.hardwareVerified,
        authorizesSigning: false,
      }),
    );
    return;
  }
  if (candidatePath) {
    // One signature slot takes 65 bytes including the short-vector length.
    const limit = format === "transaction" ? 1232 : 1232 - 65;
    const candidate = await readBytes(
      candidatePath,
      limit,
      `Expected a binary Solana ${format} file up to ${limit} bytes.`,
    );
    if (input.capsule.attestation && !verifyHardware)
      throw Error(
        "A trusted hardware verifier is required. Supply --tdx with the trusted measurements.",
      );
    if (!input.capsule.attestation && verifyHardware)
      throw Error("Required hardware evidence is missing.");
    const { verifySolanaReview } = await import("../src/capsules/review.js");
    const result = await verifySolanaReview({
      review: input,
      workerPin,
      verifyHardware,
      candidate,
      format,
    }).catch(() => {
      // Avoid disclosing private parser errors, transaction values or paths.
      throw Error(
        "Private review verification failed. Check the trusted pin, evidence, candidate format and signature.",
      );
    });
    // A valid historical review and a matching candidate are separate facts.
    // Keep the actual transfer, policy, commitment and field values private.
    const { verified: proof, matches, signature, changes } = result;
    process.stdout.write(
      JSON.stringify({
        verified: matches,
        reviewVerified: true,
        scope: proof.hardwareVerified
          ? "private-review-and-tdx"
          : "private-review",
        matches,
        signature,
        changedFields: changes.map(({ field }) => field),
        expired: Date.now() >= proof.expiresAt,
        authorizesSigning: false,
      }) + "\n",
    );
    if (!matches) process.exitCode = 1;
    return;
  }
  const proof = await verifySolanaCapsule({
    capsule: input,
    workerPin,
    verifyHardware,
  });
  process.stdout.write(
    JSON.stringify({
      verified: true,
      scope: proof.hardwareVerified
        ? "signed-evidence-and-tdx"
        : "signed-evidence-only",
      ...proof,
      expired: Date.now() >= proof.expiresAt,
    }) + "\n",
  );
}

// Bound the actual read even if the file grows after stat. Never echo a path.
async function readBytes(path, limit, error, secret = false) {
  try {
    const file = await open(
      path,
      constants.O_RDONLY |
        constants.O_NONBLOCK |
        (secret ? constants.O_NOFOLLOW : 0),
    );
    try {
      const stat = await file.stat();
      if (
        secret &&
        (stat.uid !== process.getuid() ||
          ![0o400, 0o600].includes(stat.mode & 0o7777))
      )
        throw Error();
      if (!stat.isFile() || !stat.size || stat.size > limit) throw Error();
      const data = new Uint8Array(stat.size + 1);
      let length = 0;
      while (length < data.length) {
        const { bytesRead } = await file.read(
          data,
          length,
          data.length - length,
        );
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length !== stat.size) throw Error();
      return data.subarray(0, length);
    } finally {
      await file.close();
    }
  } catch {
    throw Error(error);
  }
}

async function readPassphrase(path) {
  const error =
    "Use a local UTF-8 passphrase file owned by you with mode 0600 or 0400.";
  if (!constants.O_NOFOLLOW || !process.getuid)
    throw Error("Owner-only passphrase files require POSIX permissions.");
  const bytes = await readBytes(path, 4098, error, true);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(bytes)
      .replace(/\r?\n$/, "");
  } catch {
    throw Error(error);
  } finally {
    bytes.fill(0);
  }
}

async function readJson(path, allowArchive = false) {
  const bytes = await readBytes(
    path,
    allowArchive ? 98304 : 65536,
    "Expected up to 64 KiB of Capsule JSON or a 96 KiB encrypted file.",
  );
  try {
    const value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    if (
      bytes.length > 65536 &&
      ![encryptedReviewVersion, paymentRecoveryVersion].includes(value?.version)
    )
      throw Error();
    return value;
  } catch {
    throw Error("Invalid Capsule JSON.");
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode ??= 1;
});
