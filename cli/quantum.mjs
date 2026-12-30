#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { parseArgs } from "node:util";
import { readPacket } from "./vote-input.mjs";
import {
  decodeRecordJson,
  decodeVectorInput,
} from "../src/capsules/readiness-archive.js";
import { signedWireFromJson } from "../src/capsules/readiness-execution.js";
import {
  compareQuantumTransactions,
  measureQuantumTransactions,
  planQuantumBudget,
  simulateQuantumBudget,
} from "../src/capsules/quantum.js";

const help = `qavvi-quantum measure FILE...
qavvi-quantum verify FILE [--state STATE.json] [--policy POLICY.json] [--wire signed.bin]
qavvi-quantum compare --baseline BEFORE.json AFTER.json [--max-regression-bps N]
qavvi-quantum budget CU...
qavvi-quantum simulate --edgenet FILE [--samples N] [--require-feasible-samples]
  [--expect-id ID] [--transaction-sha256 HEX] [--require-evidence-pins]

All commands accept --max-cu N, --headroom-bps N and --min-samples N.
Use raw base64 getTransaction JSON. Repeat --baseline for each earlier record.
Measure and compare take up to 128 records per group. Use comparable workloads.
Verify requires trusted public prior state for Vector. Never pass private keys.
Budget takes successful CU measurements only. It checks no signatures.

Only simulate uses the network. It accepts signed binary or .json and sends a
signature-redacted copy to Edgenet. The RPC sees accounts, instructions and
embedded signatures. Nothing is signed or broadcast. No command proves finality.
Before any request, --expect-id checks the signed v2 message ID and
--transaction-sha256 checks the entire file, including JSON whitespace.
Use 64 lowercase hex digits for each. --require-evidence-pins requires the file digest.

--require-feasible-samples rejects a plan before RPC if --samples (default 3,
range 1 to 10) is below --min-samples (default 1). It never adds attempts.

Exit 0 means passed, 1 means a gate or simulation failed and 2 means invalid input.`;

function check(ok) {
  if (!ok) throw Error("Invalid input");
}

let remaining = 32 * 1024 * 1024;
function read(path, max) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(
      stat.isFile() && stat.size > 0 && stat.size <= Math.min(max, remaining),
    );
    remaining -= stat.size;
    const buffer = Buffer.alloc(stat.size);
    for (let i = 0; i < buffer.length; ) {
      const n = readSync(fd, buffer, i, buffer.length - i, i);
      check(n > 0);
      i += n;
    }
    check(fstatSync(fd).size === stat.size);
    return buffer;
  } finally {
    closeSync(fd);
  }
}

function pin(path) {
  return decodeVectorInput(read(path, 64 * 1024));
}

function simulationWire(path, digest, required) {
  const json = /\.json$/i.test(path);
  const limit = json ? 512 * 1024 : 8192;
  let bytes;
  if (required || digest !== undefined) {
    check(/^[0-9a-f]{64}$/.test(digest ?? ""));
    const file = lstatSync(path, { bigint: true });
    check(file.isFile() && file.nlink === 1n);
    // Check and decode the same bounded read, even if the path is replaced.
    bytes = readPacket(path, limit, file);
    check(createHash("sha256").update(bytes).digest("hex") === digest);
  } else {
    bytes = read(path, limit);
  }
  return json ? signedWireFromJson(bytes) : bytes;
}

function records(paths) {
  check(paths.length >= 1 && paths.length <= 128);
  return paths.map((path) => decodeRecordJson(read(path, 512 * 1024)));
}

function integer(value) {
  check(/^(0|[1-9][0-9]{0,6})$/.test(value));
  return Number(value);
}

async function run(mode, ...args) {
  const string = { type: "string" };
  const options = {
    "max-cu": string,
    "headroom-bps": string,
    "min-samples": string,
  };
  if (mode === "verify")
    Object.assign(options, { state: string, policy: string, wire: string });
  if (mode === "simulate")
    Object.assign(options, {
      edgenet: { type: "boolean" },
      samples: string,
      "require-feasible-samples": { type: "boolean" },
      "expect-id": string,
      "transaction-sha256": string,
      "require-evidence-pins": { type: "boolean" },
    });
  if (mode === "compare")
    Object.assign(options, {
      baseline: { type: "string", multiple: true },
      "max-regression-bps": string,
    });
  const {
    positionals: paths,
    values,
    tokens,
  } = parseArgs({
    args,
    options,
    tokens: true,
    allowPositionals: true,
    strict: true,
  });
  const seen = new Set();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    check(token.name === "baseline" || !seen.has(token.name));
    seen.add(token.name);
  }
  const settings = {};
  for (const [flag, key] of Object.entries({
    "max-cu": "maxUnits",
    "headroom-bps": "headroomBps",
    "min-samples": "minSamples",
    "max-regression-bps": "maxRegressionBps",
    samples: "samples",
  }))
    if (Object.hasOwn(values, flag)) settings[key] = integer(values[flag]);

  if (mode === "budget")
    return {
      source: "raw-cu",
      ...planQuantumBudget(paths.map(integer), settings),
    };
  if (mode === "measure")
    return measureQuantumTransactions(records(paths), settings);
  if (mode === "compare") {
    check(values.baseline?.length);
    return compareQuantumTransactions(
      records(values.baseline),
      records(paths),
      settings,
    );
  }
  check(paths.length === 1);
  const [path] = paths;
  if (mode === "verify") {
    const pins = {};
    if (seen.has("state")) pins.priorState = pin(values.state);
    if (seen.has("policy")) pins.swapPolicy = pin(values.policy);
    if (seen.has("wire")) pins.expectedWire = read(values.wire, 8192);
    return measureQuantumTransactions(records(paths), {
      ...settings,
      requireAuthorization: true,
      checks: [pins],
    });
  }
  check(mode === "simulate" && values.edgenet === true);
  if (seen.has("require-feasible-samples"))
    settings.requireFeasibleSamples = true;
  if (seen.has("expect-id"))
    settings.expectedTransactionId = values["expect-id"];
  const wire = simulationWire(
    path,
    values["transaction-sha256"],
    values["require-evidence-pins"],
  );
  return simulateQuantumBudget(wire, settings);
}

try {
  const args = process.argv.slice(2);
  if (args.length === 1 && ["--help", "-h"].includes(args[0]))
    console.log(help);
  else {
    const report = await run(...args);
    check(typeof report?.passes === "boolean");
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.passes ? 0 : 1;
  }
} catch {
  console.error(
    "Quantum check failed. Check the inputs and options with --help.",
  );
  process.exitCode = 2;
}
