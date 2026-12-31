#!/usr/bin/env node
import { readEvidenceBytes } from "../../src/capsules/finality-files.js";
import { benchmarkByteLimit } from "../../src/capsules/readiness-archive.js";
import {
  BenchmarkDigestMismatch,
  isBenchmarkDigest,
  verifyBenchmark,
} from "./benchmark-verify-core.mjs";

const usage = `Usage: benchmark-verify.mjs <file.json> [--sha256 <digest>] [--rpc]

Verify the signed funding split and benchmark transfers offline.
Use --sha256 with 64 lowercase hex characters from a trusted source.
The digest must match the original file bytes before parsing or RPC.
Use --rpc to compare them with finalized records from the pinned Edgenet RPC.
Neither mode authenticates local timings. No wallet or submission is needed.`;

function parseOptions(args) {
  if (!args[0] || args[0].startsWith("-")) return;
  const options = { rpc: false };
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
    } else return;
  }
  return options;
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
    const report = await verifyBenchmark(run, {
      ...options,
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
        : readingRpc
          ? "Benchmark verification failed. A finalized Edgenet record is unavailable or differs."
          : "Benchmark verification failed. Check the evidence file and any requested Edgenet reads.",
    );
    process.exitCode = 1;
  }
}
