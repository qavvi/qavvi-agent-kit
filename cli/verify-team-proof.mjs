#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { teamProofLimit, verifyTeamProof } from "../src/team-proof.mjs";

function options() {
  const { values, positionals } = parseArgs({
    options: {
      fingerprint: { type: "string", multiple: true },
      offline: { type: "boolean" },
      hardware: { type: "boolean" },
      comparison: { type: "boolean" },
    },
    allowPositionals: true,
  });
  if (
    positionals.length !== 1 ||
    values.fingerprint?.length !== 1 ||
    !/^[a-f0-9]{64}$/i.test(values.fingerprint[0]) ||
    (values.offline && values.hardware)
  )
    throw Error();
  return {
    file: positionals[0],
    fingerprint: values.fingerprint[0],
    hardware: values.hardware === true,
    comparisonOnly: values.comparison === true,
  };
}

async function read(file) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const meta = await handle.stat();
    if (!meta.isFile() || meta.size <= 0 || meta.size > teamProofLimit)
      throw Error();
    const data = Buffer.alloc(meta.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(
        data,
        offset,
        data.length - offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== meta.size) throw Error();
    return data.subarray(0, offset);
  } finally {
    await handle.close();
  }
}
let args;
try {
  args = options();
} catch {
  console.error(
    "Usage: node cli/verify-team-proof.mjs [--comparison] [--offline | --hardware] --fingerprint SHA256_HEX FILE.json",
  );
  process.exitCode = 2;
}
if (args) {
  try {
    const report = await verifyTeamProof(
      await read(args.file),
      args.fingerprint,
      { hardware: args.hardware, comparisonOnly: args.comparisonOnly },
    );
    console.log(
      "Trusted fingerprint matched. ML-DSA-65 seal and all receipt signatures verified.",
    );
    console.log(
      args.hardware
        ? "Worker hardware evidence and deployment pins verified."
        : "Offline check only. Worker identities and hardware were not checked.",
    );
    console.log(
      report.steps[0].role === "First model"
        ? "Comparison: 2 of 2 models. This proof cannot establish a shared question or authenticate answer text."
        : "Included steps: " +
            report.steps.length +
            " of 3. This proof cannot authenticate a plaintext transcript.",
    );
    console.log(JSON.stringify(report, null, 2));
  } catch {
    console.error(
      "Proof verification failed. Check the proof type, original file and trusted fingerprint." +
        (args.hardware
          ? " Hardware verification also needs network access."
          : ""),
    );
    process.exitCode = 1;
  }
}
