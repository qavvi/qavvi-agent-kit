#!/usr/bin/env node
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { buildConsensusProof } from "../src/capsules/consensus-build.js";
import {
  readFinalityJSON,
  saveFinalityCheckpoint,
} from "../src/capsules/finality-files.js";

const usage = `qavvi-build-consensus --trust trust.json --target target.json --wire signed.bin
  --epochs epochs.json --votes votes.capture --shreds shreds.bin --block block.json --out proof.json

Assemble and verify a draft SIMD-0772 inclusion proof offline. Use a trusted
local directory and a new output path. Supply the signed transaction, never
a wallet or key file. Captures contain public signatures and transaction data.
No network activation, execution or settlement check.`;

async function binary(path, max) {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = constants;
  if (!O_NONBLOCK || !O_NOFOLLOW) throw Error();
  const handle = await open(path, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.size < 1n || before.size > BigInt(max))
      throw Error();
    const data = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < data.length) {
      const { bytesRead } = await handle.read(
        data,
        offset,
        data.length - offset,
        offset,
      );
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    if (
      offset !== data.length - 1 ||
      after.size !== before.size ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    )
      throw Error();
    return data.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

let phase = "parse arguments";
async function run() {
  const flags = [
    "trust",
    "target",
    "wire",
    "epochs",
    "votes",
    "shreds",
    "block",
    "out",
  ];
  const { values, tokens } = parseArgs({
    tokens: true,
    allowPositionals: false,
    options: Object.fromEntries(
      flags.map((name) => [name, { type: "string" }]),
    ),
  });
  if (tokens.length !== flags.length || flags.some((name) => !values[name]))
    throw Error();

  phase = "read bounded local inputs";
  const trust = await readFinalityJSON(values.trust, 5 * 1024 * 1024);
  const target = await readFinalityJSON(values.target, 1024);
  const epochs = await readFinalityJSON(values.epochs);
  const block = await readFinalityJSON(values.block, 32 * 1024 * 1024);
  const wire = await binary(values.wire, 8192);
  const votes = await binary(values.votes, 64 * 1024 * 1024);
  const bytes = await binary(values.shreds, 32768 * 1203);
  if (bytes.length % (32 * 1203)) throw Error();
  const dataShreds = Array.from({ length: bytes.length / 1203 }, (_, i) =>
    bytes.subarray(i * 1203, (i + 1) * 1203),
  );

  phase = "verify vote, ancestry and inclusion evidence";
  const { proof, result } = await buildConsensusProof({
    trust,
    target,
    epochs,
    block,
    wire,
    votes,
    dataShreds,
  });
  phase = "write a new proof file";
  const proofSha256 = await saveFinalityCheckpoint(values.out, proof);
  const {
    network,
    kind,
    slot,
    parentLinks,
    transactionInclusionVerified,
    executionVerified,
    networkActivationVerified,
  } = result;
  console.log(
    JSON.stringify(
      {
        network,
        kind,
        slot,
        parentLinks,
        proofSha256,
        transactionInclusionVerified,
        executionVerified,
        networkActivationVerified,
      },
      null,
      2,
    ),
  );
}

if (process.argv.length === 3 && process.argv[2] === "--help")
  console.log(usage);
else
  run().catch(() => {
    console.error("Could not " + phase + ". See qavvi-build-consensus --help.");
    process.exitCode = 1;
  });
