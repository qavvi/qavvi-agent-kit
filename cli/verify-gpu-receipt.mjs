#!/usr/bin/env node
import { open } from "node:fs/promises";
import {
  gpuReceiptMaxBytes,
  verifyGpuReceipt,
} from "../review/src/confidential/receipt.js";

async function readReceipt(file) {
  const handle = await open(file, "r");
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > gpuReceiptMaxBytes) throw Error();
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

const args = process.argv.slice(2);
const offline = args[0] === "--offline";
if (offline) args.shift();
if (args.length !== 1 || args[0].startsWith("-")) {
  console.error("Usage: node cli/verify-gpu-receipt.mjs [--offline] FILE.json");
  process.exitCode = 2;
} else {
  const receipt = await readReceipt(args[0]).catch(() => null);
  if (!receipt) {
    console.error("Expected a GPU receipt JSON file up to 3.5 MB.");
    process.exitCode = 1;
  } else {
    try {
      const summary = await verifyGpuReceipt(receipt, { hardware: !offline });
      console.log(
        summary.hardware
          ? "Worker signature, hardware evidence and pinned deployment verified."
          : "Signature matches the supplied public key. Worker identity and hardware were not checked.",
      );
      console.log(JSON.stringify(summary, null, 2));
      console.log(
        "The hashes cover wire data. This file cannot authenticate a plaintext transcript.",
      );
    } catch (error) {
      console.error("GPU receipt verification failed.", error.message);
      process.exitCode = 1;
    }
  }
}
