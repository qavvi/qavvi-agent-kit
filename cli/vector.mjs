#!/usr/bin/env node
import { openSync, fstatSync, readSync, closeSync } from "node:fs";
import { parseArgs } from "node:util";
import { decodeRecordJson } from "../src/capsules/readiness-archive.js";
import { signedWireFromJson } from "../src/capsules/readiness-execution.js";
import {
  inspectVectorAuthorization,
  inspectVectorCompute,
  verifyVectorAuthorization,
  verifyVectorSignatures,
  verifyVectorSwap,
  compareVectorRotation,
  readVectorCheckpoint,
  verifyVectorHistory,
  verifyVectorRotation,
} from "../src/capsules/vector.js";

const help = `qavvi-vector inspect TX
qavvi-vector compute GET_TRANSACTION.json [--max-cu UNITS]
qavvi-vector signatures TX --keys PUBLIC_KEYS.json
qavvi-vector verify TX --state PRIOR_STATE.json
qavvi-vector swap TX --state PRIOR_STATE.json --policy SWAP_POLICY.json
qavvi-vector rotation BEFORE CHANGE AFTER --keys ORIGINAL_PUBLIC_KEYS.json
qavvi-vector checkpoint VECTOR_ADDRESS GET_ACCOUNT_INFO.json
qavvi-vector history [SWAP] BEFORE CHANGE AFTER --state CHECKPOINTS.json --policy POLICY.json

TX is a signed v1 binary file or a base64 getTransaction result (.json).
All commands run offline. Provide only public keys and public nonce state.
Inspect decodes instructions. Signatures checks the named digest only.
Compute checks RPC-reported costs against the signed envelope and runtime logs.
Verify binds the signed digest to the instructions and supplied prior state.
Rotation compares Squads intents and checks the member change only.
Checkpoint reads a trusted XMSS or ML-DSA-44 account snapshot.
History binds both payments and the migration to the supplied state and policy.
None establish execution, historical account state or finality.`;

function requireValid(ok) {
  if (!ok) throw Error("Invalid input");
}
function read(path, limit) {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    requireValid(stat.isFile() && stat.size > 0 && stat.size <= limit);
    const buf = Buffer.alloc(stat.size);
    let i = 0;
    while (i < buf.length) {
      const n = readSync(fd, buf, i, buf.length - i, i);
      requireValid(n > 0);
      i += n;
    }
    requireValid(fstatSync(fd).size === i);
    return buf;
  } finally {
    closeSync(fd);
  }
}
const json = (path, max = 32 * 1024) =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(read(path, max)));
const wire = (path) =>
  path.toLowerCase().endsWith(".json")
    ? signedWireFromJson(read(path, 512 * 1024))
    : read(path, 4096);
function run() {
  const str = { type: "string" };
  const {
    values: v,
    positionals: p,
    tokens,
  } = parseArgs({
    options: {
      keys: str,
      state: str,
      policy: str,
      "max-cu": str,
      help: { type: "boolean" },
    },
    tokens: true,
    allowPositionals: true,
  });
  if (v.help) {
    console.log(help);
    return;
  }
  const [mode, ...inputs] = p;
  requireValid(
    tokens.filter((t) => t.kind === "option").length === Object.keys(v).length,
  );
  if (mode === "compute") {
    requireValid(
      inputs.length === 1 && Object.keys(v).every((k) => k === "max-cu"),
    );
    const cap = v["max-cu"];
    const report = inspectVectorCompute(
      decodeRecordJson(read(inputs[0], 512 * 1024)),
    );
    if (cap !== undefined) {
      requireValid(/^[1-9]\d{0,6}$/.test(cap) && Number(cap) <= 1_400_000);
      if (report.units > Number(cap)) {
        console.error(
          `Vector used ${report.units} CU, above the ${cap} CU ceiling.`,
        );
        process.exitCode = 1;
      }
    }
    return report;
  }
  requireValid(v["max-cu"] === undefined);
  if (mode === "history") {
    requireValid(
      (inputs.length === 3 || inputs.length === 4) &&
        v.policy &&
        v.state &&
        v.keys === undefined,
    );
    const check =
      inputs.length === 4 ? verifyVectorHistory : verifyVectorRotation;
    return check(...inputs.map(wire), json(v.state), json(v.policy));
  }
  if (mode === "checkpoint") {
    requireValid(inputs.length === 2 && Object.keys(v).length === 0);
    const data = json(inputs[1], 64 * 1024);
    requireValid(!Object.hasOwn(data, "error"));
    return readVectorCheckpoint(
      Object.hasOwn(data, "result") ? data.result : data,
      inputs[0],
    );
  }
  requireValid(inputs.length === (mode === "rotation" ? 3 : 1));
  requireValid((mode === "swap") === (v.policy !== undefined));
  let result;
  if (mode === "inspect" && v.keys === undefined && v.state === undefined)
    result = inspectVectorAuthorization(wire(inputs[0]));
  else if (mode === "signatures" && v.keys && v.state === undefined)
    result = verifyVectorSignatures(wire(inputs[0]), json(v.keys));
  else if (mode === "verify" && v.state && v.keys === undefined)
    result = verifyVectorAuthorization(wire(inputs[0]), json(v.state));
  else if (mode === "swap" && v.state && v.policy && v.keys === undefined)
    result = verifyVectorSwap(wire(inputs[0]), json(v.state), json(v.policy));
  else if (mode === "rotation" && v.keys && v.state === undefined)
    result = compareVectorRotation(...inputs.map(wire), json(v.keys));
  else throw Error("Invalid options");
  return result;
}
try {
  const result = run();
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch {
  console.error(
    "Vector check failed. Check the signed bytes, expected public keys, prior state and supported layout. Use --help for usage.",
  );
  process.exitCode = 2;
}
