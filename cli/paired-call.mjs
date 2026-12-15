#!/usr/bin/env node
import { lstat, open, unlink } from "node:fs/promises";
import { readPair } from "./pair-file.mjs";
import { parseArgs } from "node:util";
import { pairWorker } from "../shared/paired-client.js";
import { read } from "./studio-file.mjs";

const utf8 = new TextDecoder("utf-8", { fatal: true });

function paths() {
  const path = { type: "string", multiple: true };
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: { "pair-file": path, input: path, out: path },
  });
  return ["pair-file", "input", "out"].map((name) => {
    if (values[name]?.length !== 1 || !values[name][0]) throw Error();
    return values[name][0];
  });
}

async function run() {
  const [pairFile, input, out] = paths();
  const pairing = await readPair(pairFile);
  const secret = pairing.split(":")[2];
  const message = utf8.decode(await read(input, 48000));
  if (
    !secret ||
    !message.trim() ||
    message.length > 12000 ||
    message.includes(secret) ||
    /qavvi-pair-v1:/i.test(message)
  )
    throw Error();

  // Exclusively reserve the receipt before contacting the worker. Never
  // send a second request to compensate for a failed write or disconnected terminal.
  const handle = await open(out, "wx", 0o600);
  let worker,
    saved = false;
  try {
    const signal = AbortSignal.timeout(120000);
    worker = await pairWorker(pairing, signal);
    const { answer, evidence } = await worker.ask(message, signal);
    if (
      answer.includes(secret) ||
      /qavvi-pair-v1:|[\x00-\x08\x0b-\x1f\x7f-\x9f]/i.test(answer)
    )
      throw Error();
    await handle.writeFile(JSON.stringify(evidence) + "\n");
    await handle.sync();
    saved = true;
    process.stdout.write(answer + "\n");
  } finally {
    worker?.disconnect();
    try {
      if (!saved) {
        const own = await handle.stat();
        const current = await lstat(out);
        if (current.dev === own.dev && current.ino === own.ino)
          await unlink(out);
      }
    } finally {
      await handle.close();
    }
  }
}

process.umask(0o077);
try {
  await run();
} catch {
  console.error(
    "Paired call failed. Check --pair-file, --input, the unused --out path and the running worker. No retry was made.",
  );
  process.exitCode = 1;
}
