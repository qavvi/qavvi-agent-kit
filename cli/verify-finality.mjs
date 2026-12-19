#!/usr/bin/env node
import { open } from "node:fs/promises";
import {
  verifyFinalityBundle,
  replayFinalityBundle,
} from "../src/capsules/finality.js";

const usage = `qavvi-verify-finality --demo
qavvi-verify-finality --trust trusted.json --proof proof.json --slot SLOT --block-id BASE58

Offline SIMD-0772 draft block check. Supply an independent trust file and
expected target. No network access, wallet, transaction inclusion or credit.`;

async function read(file, limit) {
  const input = await open(file, "r");
  try {
    const stat = await input.stat();
    if (!stat.isFile() || stat.size < 2 || stat.size > limit)
      throw Error("Invalid file size or type.");
    const buffer = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < buffer.length) {
      const { bytesRead } = await input.read(
        buffer,
        used,
        buffer.length - used,
      );
      if (!bytesRead) break;
      used += bytesRead;
    }
    if (used !== stat.size) throw Error("Input file changed.");
    try {
      return JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          buffer.subarray(0, used),
        ),
      );
    } catch {
      throw Error("Invalid JSON input.");
    }
  } finally {
    await input.close();
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  const demo = args.length === 1 && args[0] === "--demo";
  const file = (name) =>
    new URL(
      "../examples/solana/finality-demo/" + name + ".json",
      import.meta.url,
    );
  if (
    !demo &&
    (args.length !== 8 ||
      args[0] !== "--trust" ||
      args[2] !== "--proof" ||
      args[4] !== "--slot" ||
      args[6] !== "--block-id")
  )
    throw Error(usage);
  const target = demo
    ? await read(file("target"), 1024)
    : { slot: args[5], blockId: args[7] };
  const trust = await read(demo ? file("trust") : args[1], 5 * 1024 * 1024);
  const bundle = await read(demo ? file("bundle") : args[3], 64 * 1024 * 1024);
  const { result, trace } = demo
    ? replayFinalityBundle(bundle, trust, target)
    : { result: verifyFinalityBundle(bundle, trust, target) };
  console.log(
    JSON.stringify(
      {
        source: demo ? "synthetic-demo" : "caller-supplied",
        trace,
        ...result,
        networkActivationVerified: false,
      },
      null,
      2,
    ),
  );
}

main(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
