#!/usr/bin/env node
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { bootstrapFinality } from "../src/capsules/finality-bootstrap.js";
import {
  readFinalityJSON,
  saveFinalityCheckpoint,
} from "../src/capsules/finality-files.js";

const usage = `qavvi-bootstrap-finality --replay replay.json --sha256 SHA256 --trust-out trust.json --epochs-out epochs.json [--previous earlier-trust.json]

Use a SHA-256 pin from your authenticated validator replay exporter. A pin
from the proof supplier establishes no authority. Both output paths must be
new files in trusted local directories. This offline command checks replay
metadata and registrations. It cannot verify bank ancestry, feature activation,
validator admission, raw stake history or block finality.`;

async function readReplay(path) {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = constants;
  if (!O_NONBLOCK || !O_NOFOLLOW) throw Error();
  const file = await open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > 64 * 1024 * 1024)
      throw Error();
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await file.read(
        data,
        offset,
        data.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw Error();
    return data.subarray(0, offset);
  } finally {
    await file.close();
  }
}

let phase = "parse arguments";
async function run() {
  const str = { type: "string" };
  const { values: v, tokens } = parseArgs({
    tokens: true,
    options: {
      replay: str,
      sha256: str,
      "trust-out": str,
      "epochs-out": str,
      previous: str,
    },
  });
  const trust = v["trust-out"],
    epochs = v["epochs-out"];
  if (
    !v.replay ||
    !v.sha256 ||
    !trust ||
    !epochs ||
    resolve(trust) === resolve(epochs) ||
    v.previous === "" ||
    tokens.length !== Object.keys(v).length
  )
    throw Error();
  phase = "read the replay or prior trust";
  const data = await readReplay(v.replay);
  const previous = v.previous
    ? await readFinalityJSON(v.previous, 5 * 1024 * 1024)
    : undefined;
  phase = "validate the independent pin, replay and trust history";
  const result = bootstrapFinality(data, v.sha256, previous);
  phase = "create new epoch and trust files";
  for (const path of [trust, epochs]) {
    try {
      await lstat(path);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      throw error;
    }
    throw Error();
  }
  // Publish the trust file last. Neither output replaces an existing file.
  const epochsSha256 = await saveFinalityCheckpoint(epochs, result.epochs);
  const trustSha256 = await saveFinalityCheckpoint(trust, result.trust);
  console.log(
    JSON.stringify({ ...result.audit, epochsSha256, trustSha256 }, null, 2),
  );
}
if (process.argv.length === 3 && process.argv[2] === "--help")
  console.log(usage);
else
  run().catch(() => {
    console.error(
      "Could not " + phase + ". See qavvi-bootstrap-finality --help.",
    );
    process.exitCode = 1;
  });
