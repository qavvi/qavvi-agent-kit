#!/usr/bin/env node
import { readEvidenceBytes } from "../../src/capsules/finality-files.js";
import { benchmarkByteLimit } from "../../src/capsules/readiness-archive.js";
import { verifyBenchmark } from "./benchmark-verify-core.mjs";

const usage = `Usage: benchmark-verify.mjs <file.json> [--rpc]

Verify the signed funding split and benchmark transfers offline.
Use --rpc to compare them with finalized records from the pinned Edgenet RPC.
Neither mode authenticates local timings. No wallet or submission is needed.`;

const args = process.argv.slice(2);
if (args.length === 1 && args[0] === "--help") {
  console.log(usage);
} else if (
  !args[0] ||
  args[0].startsWith("-") ||
  args.length > 2 ||
  (args.length === 2 && args[1] !== "--rpc")
) {
  console.error(usage);
  process.exitCode = 2;
} else {
  let readingRpc = false;
  try {
    const run = await readEvidenceBytes(args[0], benchmarkByteLimit);
    const report = await verifyBenchmark(run, {
      rpc: args.length === 2,
      onProgress() {
        readingRpc = true;
      },
    });
    console.log(JSON.stringify(report, null, 2));
  } catch {
    // Avoid echoing parser diagnostics, raw RPC bodies or untrusted file data.
    console.error(
      readingRpc
        ? "Benchmark verification failed. A finalized Edgenet record is unavailable or differs."
        : "Benchmark verification failed. Check the evidence file and any requested Edgenet reads.",
    );
    process.exitCode = 1;
  }
}
