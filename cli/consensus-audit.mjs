#!/usr/bin/env node
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { replayFinalityBundle } from "../src/capsules/finality-core.js";
import { verifyConsensusNative } from "./consensus-audit-native.mjs";

const usage = `qavvi-audit-consensus --demo
qavvi-audit-consensus --trust trusted.json --proof bundle.json --slot SLOT --block-id BASE58

Cross-check draft SIMD-0772 direct block certificates offline with OpenSSL and Noble.
Use independently authenticated trust pins and a separately chosen target.
Requires Node.js 24.8 or newer with OpenSSL ML-DSA-44 context support.
No network activation, transaction inclusion or settlement check.`;

class AuditError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// Compare the full certificate and every intermediate continuity decision.
// No positive report may be emitted when either engine rejects the bundle.
export function requireMatchingConsensus(native, sdk) {
  if (!native && !sdk)
    throw new AuditError(
      "QAVVI_AUDIT_REJECTED",
      "Both verifiers rejected the supplied evidence.",
    );
  if (!native || !sdk || !isDeepStrictEqual(native, sdk))
    throw new AuditError(
      "QAVVI_AUDIT_DISAGREEMENT",
      "Consensus verifiers disagree. No certificate accepted.",
    );
}

export function auditConsensus(bundle, trust, target) {
  let native, sdk;
  try {
    native = verifyConsensusNative(bundle, trust, target);
  } catch (err) {
    if (err?.code === "QAVVI_AUDIT_RUNTIME")
      throw new AuditError(
        err.code,
        "Native audit unavailable. Use Node.js 24.8 or newer with OpenSSL ML-DSA-44 context support.",
      );
  }
  try {
    sdk = replayFinalityBundle(bundle, trust, target);
  } catch {
    // Never print verifier errors containing untrusted data.
  }
  requireMatchingConsensus(native, sdk);
  return {
    proposal: "SIMD-0772",
    agreement: true,
    engines: ["node:crypto/OpenSSL", "@noble/post-quantum"],
    node: process.versions.node,
    openssl: process.versions.openssl,
    result: native.result,
    trace: native.trace,
    networkActivationVerified: false,
    transactionInclusionVerified: false,
    settlementVerified: false,
  };
}

function read(path, maxBytes) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 2 || stat.size > maxBytes) throw Error();
    const bytes = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used);
      if (!n) break;
      used += n;
    }
    if (used !== stat.size) throw Error();
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used)),
    );
  } finally {
    closeSync(fd);
  }
}

function run(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  const demo = args.length === 1 && args[0] === "--demo";
  const file = (name) =>
    new URL(
      "../examples/solana/finality-demo/" + name + ".json",
      import.meta.url,
    );
  let trust, proof, target;
  if (demo) {
    trust = file("trust");
    proof = file("bundle");
    target = read(file("target"), 1024);
  } else {
    const string = { type: "string" };
    const { values, tokens } = parseArgs({
      args,
      tokens: true,
      allowPositionals: false,
      options: {
        trust: string,
        proof: string,
        slot: string,
        "block-id": string,
      },
    });
    if (
      tokens.length !== 4 ||
      !values.trust ||
      !values.proof ||
      !values.slot ||
      !values["block-id"]
    )
      throw Error();
    ({ trust, proof } = values);
    target = { slot: values.slot, blockId: values["block-id"] };
  }
  const pins = read(trust, 5 * 1024 * 1024);
  const bundle = read(proof, 64 * 1024 * 1024);
  const audit = auditConsensus(bundle, pins, target);
  console.log(
    JSON.stringify(
      { source: demo ? "synthetic-demo" : "caller-supplied", ...audit },
      null,
      2,
    ),
  );
}

const main =
  import.meta.main ??
  (process.argv[1] &&
    existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === fileURLToPath(import.meta.url));
if (main) {
  try {
    run(process.argv.slice(2));
  } catch (err) {
    console.error(
      err instanceof AuditError
        ? err.message
        : "Invalid arguments or input files. Run qavvi-audit-consensus --help.",
    );
    process.exitCode =
      err instanceof AuditError && err.code !== "QAVVI_AUDIT_RUNTIME" ? 1 : 2;
  }
}
