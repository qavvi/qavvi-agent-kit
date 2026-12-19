#!/usr/bin/env node
import { open } from "node:fs/promises";
import {
  verifyFinalityBundle,
  replayFinalityBundle,
} from "../src/capsules/finality.js";
import { fetchVerifiedFinality } from "../src/capsules/finality-client.js";
import { readFinalityToken } from "./finality-token.mjs";

const usage = `qavvi-verify-finality --demo
qavvi-verify-finality --trust trusted.json --proof proof.json --slot SLOT --block-id BASE58
qavvi-verify-finality --trust trusted.json --server http://127.0.0.1:PORT --slot SLOT --block-id BASE58 --token-file token.json

Check draft SIMD-0772 block votes against independent trust and an expected block.
The demo and file checks run offline. Server mode fetches the proof from a local
service using an owner-only token file. All verification runs locally.
No wallet access, network activation check, transaction inclusion or credit.`;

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
  const local =
    args.length === 10 && args[2] === "--server" && args[8] === "--token-file";
  const offline = args.length === 8 && args[2] === "--proof";
  const file = (name) =>
    new URL(
      "../examples/solana/finality-demo/" + name + ".json",
      import.meta.url,
    );
  if (
    !demo &&
    ((!local && !offline) ||
      args[0] !== "--trust" ||
      args[4] !== "--slot" ||
      args[6] !== "--block-id")
  )
    throw Error(usage);
  if (local) {
    const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(args[3]);
    if (!match || Number(match[1]) > 65535) throw Error(usage);
  }
  const target = demo
    ? await read(file("target"), 1024)
    : { slot: args[5], blockId: args[7] };
  const trust = await read(demo ? file("trust") : args[1], 5 * 1024 * 1024);
  let result, trace;
  if (local) {
    result = await fetchVerifiedFinality({
      baseURL: args[3],
      trust,
      target,
      token: await readFinalityToken(args[9]),
    });
  } else {
    const bundle = await read(
      demo ? file("bundle") : args[3],
      64 * 1024 * 1024,
    );
    if (demo) ({ result, trace } = replayFinalityBundle(bundle, trust, target));
    else result = verifyFinalityBundle(bundle, trust, target);
  }
  console.log(
    JSON.stringify(
      {
        source: demo
          ? "synthetic-demo"
          : local
            ? "local-service"
            : "caller-supplied",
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
