#!/usr/bin/env node
import { constants, open } from "node:fs/promises";
import { verifySolanaCapsule } from "../src/capsules/solana.js";

const usage = [
  "Usage: qavvi-verify-capsule capsule.json --pin <trusted-worker-fingerprint> [--tdx trusted-measurements.json]",
  "       qavvi-verify-capsule private-review.json --pin <trusted-worker-fingerprint> (--message message.bin | --transaction transaction.bin) [--tdx trusted-measurements.json]",
].join("\n");

function options([path, ...args]) {
  const flags = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (
      !["--pin", "--message", "--transaction", "--tdx"].includes(flag) ||
      flags.has(flag) ||
      !value ||
      value.startsWith("--")
    )
      throw Error(usage);
    flags.set(flag, value);
  }
  const workerPin = flags.get("--pin");
  if (
    !path ||
    path.startsWith("--") ||
    !/^[0-9a-f]{64}$/.test(workerPin) ||
    (flags.has("--message") && flags.has("--transaction"))
  )
    throw Error(usage);
  return {
    path,
    workerPin,
    tdx: flags.get("--tdx"),
    candidatePath: flags.get("--message") ?? flags.get("--transaction"),
    format: flags.has("--message") ? "message" : "transaction",
  };
}

async function main() {
  const { path, workerPin, tdx, candidatePath, format } = options(
    process.argv.slice(2),
  );
  const input = await readJson(path);
  if (candidatePath && !input?.capsule)
    throw Error(
      "Comparing transaction bytes requires a private review JSON file. Public Capsule evidence alone cannot identify a message.",
    );
  if (!candidatePath && input?.capsule)
    throw Error("A private review requires --message or --transaction.");

  let verifyHardware;
  if (tdx) {
    const { createTdxVerifier } = await import("../src/capsules/tdx.js");
    const measurements = await readJson(tdx);
    verifyHardware = createTdxVerifier({ measurements });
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
async function readBytes(path, limit, error) {
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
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

async function readJson(path) {
  const bytes = await readBytes(
    path,
    65536,
    "Expected a Capsule JSON file up to 64 KiB.",
  );
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw Error("Invalid Capsule JSON.");
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
