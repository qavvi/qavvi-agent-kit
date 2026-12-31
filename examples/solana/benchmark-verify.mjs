#!/usr/bin/env node
import {
  readEvidenceBytes,
  saveFinalityCheckpoint,
} from "../../src/capsules/finality-files.js";
import { benchmarkByteLimit } from "../../src/capsules/readiness-archive.js";
import {
  BenchmarkDigestMismatch,
  extractBenchmarkTransfer,
  isBenchmarkDigest,
  isBenchmarkTransferId,
  verifyBenchmark,
} from "./benchmark-verify-core.mjs";

const usage = `Usage: benchmark-verify.mjs <file.json> [--sha256 <digest>] [--rpc]
       benchmark-verify.mjs <file.json> --sha256 <digest> --transaction-id <id> --save-record <new.json>

Verify the signed funding split and benchmark transfers offline.
Use --sha256 with 64 lowercase hex characters from a trusted source.
The digest must match the original file bytes before parsing or RPC.
Use --rpc to compare them with finalized records from the pinned Edgenet RPC.
Export one measured transfer offline to a new JSON file for readiness checks.
Neither mode authenticates local timings. No wallet or submission is needed.`;

function parseOptions(args) {
  if (!args[0] || args[0].startsWith("-")) return;
  const options = { rpc: false };
  let expectedTransactionId;
  let destination;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--rpc" && !options.rpc) {
      options.rpc = true;
    } else if (
      args[i] === "--sha256" &&
      !Object.hasOwn(options, "expectedSha256")
    ) {
      const digest = args[++i];
      if (!isBenchmarkDigest(digest)) return;
      options.expectedSha256 = digest;
    } else if (
      args[i] === "--transaction-id" &&
      expectedTransactionId === undefined
    ) {
      expectedTransactionId = args[++i];
      if (!isBenchmarkTransferId(expectedTransactionId)) return;
    } else if (args[i] === "--save-record" && destination === undefined) {
      destination = args[++i];
      if (!destination?.endsWith(".json") || destination.startsWith("-"))
        return;
    } else return;
  }
  if (destination === undefined && expectedTransactionId === undefined)
    return { verify: options };
  if (
    options.rpc ||
    !Object.hasOwn(options, "expectedSha256") ||
    !destination ||
    !expectedTransactionId
  )
    return;
  return {
    destination,
    transfer: { expectedSha256: options.expectedSha256, expectedTransactionId },
  };
}

async function saveTransfer(bytes, options) {
  const transfer = extractBenchmarkTransfer(bytes, options.transfer);
  const record = JSON.parse(new TextDecoder().decode(transfer.recordBytes));
  // The existing atomic JSON writer refuses overwrites and symlinks.
  const recordSha256 = await saveFinalityCheckpoint(
    options.destination,
    record,
  );
  if (recordSha256 !== transfer.recordSha256) throw Error();
  return {
    verification: transfer.verification,
    network: transfer.network,
    archiveSha256: transfer.archiveSha256,
    recordSha256,
    wireSha256: transfer.wireSha256,
  };
}

const args = process.argv.slice(2);
const options = parseOptions(args);
if (args.length === 1 && args[0] === "--help") {
  console.log(usage);
} else if (!options) {
  console.error(usage);
  process.exitCode = 2;
} else {
  let readingRpc = false;
  try {
    const run = await readEvidenceBytes(args[0], benchmarkByteLimit);
    const report = Object.hasOwn(options, "transfer")
      ? await saveTransfer(run, options)
      : await verifyBenchmark(run, {
          ...options.verify,
          onProgress() {
            readingRpc = true;
          },
        });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    // Avoid echoing parser diagnostics, raw RPC bodies or untrusted file data.
    console.error(
      error instanceof BenchmarkDigestMismatch
        ? "Benchmark archive SHA-256 mismatch."
        : Object.hasOwn(options, "transfer")
          ? "Benchmark export failed. Check the archive, transfer ID and unused output path."
          : readingRpc
            ? "Benchmark verification failed. A finalized Edgenet record is unavailable or differs."
            : "Benchmark verification failed. Check the evidence file and any requested Edgenet reads.",
    );
    process.exitCode = 1;
  }
}
