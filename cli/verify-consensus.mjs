#!/usr/bin/env node
import { parseArgs, isDeepStrictEqual } from "node:util";
import { openSync, closeSync, constants, fstatSync, readSync } from "node:fs";
import { auditConsensus } from "./consensus-audit.mjs";
import {
  verifyConsensusTransaction,
  consensusExampleGenesis,
} from "../src/capsules/consensus.js";

const usage = `qavvi-verify-consensus --demo
qavvi-verify-consensus --trust trust.json --target target.json --wire signed.bin --proof proof.json [--expect-genesis BASE58]

Offline draft SIMD-0772 check for direct and ancestor blocks. Requires Node 24.8+
with native OpenSSL ML-DSA-44 support. Supply independent validator pins, block
coordinates and signed transaction bytes. Never pass wallet or key files.
--expect-genesis also rejects the bundled synthetic network. No RPC, live
activation, execution or settlement check.`;

function read(file, max) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > max) throw Error();
    const data = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < data.length) {
      const n = readSync(fd, data, offset, data.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    if (offset !== stat.size) throw Error();
    return data.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}
function json(file, limit) {
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(read(file, limit)),
  );
}
let phase = "arguments or files";
async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  const demo = args.length === 1 && args[0] === "--demo";
  const files = {
    trust: "trust.json",
    target: "target.json",
    wire: "signed.bin",
    proof: "proof.json",
  };
  const string = { type: "string" };
  const { values, tokens } = parseArgs({
    args: demo ? [] : args,
    tokens: true,
    allowPositionals: false,
    options: {
      trust: string,
      target: string,
      wire: string,
      proof: string,
      "expect-genesis": string,
    },
  });
  if (tokens.length !== Object.keys(values).length) throw Error();
  for (const [key, name] of Object.entries(files)) {
    if (!demo && !values[key]) throw Error();
    files[key] = demo
      ? new URL("../examples/solana/consensus-demo/" + name, import.meta.url)
      : values[key];
  }
  const trust = json(files.trust, 5 * 1024 * 1024);
  const target = json(files.target, 1024);
  const wire = read(files.wire, 8192);
  const proof = json(files.proof, 64 * 1024 * 1024);
  const genesis = values["expect-genesis"];
  phase = "genesis policy";
  if (
    genesis !== undefined &&
    (!genesis ||
      trust.genesisHash !== genesis ||
      genesis === consensusExampleGenesis)
  )
    throw Error();
  phase = "transaction, inclusion or finality evidence";
  const verified = await verifyConsensusTransaction({
    trust,
    target,
    proof,
    wire,
  });
  phase = "independent certificate cross-check";
  const audit = auditConsensus(proof.bundle, trust, proof.descendant ?? target);
  if (
    !isDeepStrictEqual(audit.result.certificate, verified.certificate) ||
    audit.result.genesisHash !== verified.genesisHash ||
    audit.result.revision !== verified.revision
  )
    throw Error();
  const { engines, agreement, trace, node, openssl } = audit;
  console.log(
    JSON.stringify(
      {
        source: demo ? "synthetic-demo" : "local-files",
        verified,
        certificateAudit: { engines, agreement, trace, node, openssl },
      },
      null,
      2,
    ),
  );
}
main(process.argv.slice(2)).catch((e) => {
  const unavailable = e?.code === "QAVVI_AUDIT_RUNTIME";
  console.error(
    unavailable
      ? "Use Node 24.8 or newer with native ML-DSA-44 support. No result accepted."
      : "No result accepted. Check " +
          phase +
          ". See qavvi-verify-consensus --help.",
  );
  process.exitCode = unavailable || phase === "arguments or files" ? 2 : 1;
});
