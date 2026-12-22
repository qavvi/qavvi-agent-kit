#!/usr/bin/env node
import { constants, openSync, fstatSync, readSync, closeSync } from "node:fs";
import { parseArgs } from "node:util";
import { signedBytesFromRecord } from "../src/capsules/readiness-execution.js";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";
import {
  inspectVectorSwapSettlement,
  verifyVectorSwapSettlement,
} from "../src/capsules/vector-settlement.js";

const help = `qavvi-vector-settlement TX --state PRIOR.json --policy POLICY.json
  --output-decimals N --max-fee LAMPORTS --max-payer-debit LAMPORTS
  (--record RESULT.json | --live-devnet)

TX is a signed v1 binary file or a base64 getTransaction result (.json).
Provide independent public keys, nonce, swap limits and fee budgets.
--record reads a separate getTransaction result offline.
--live-devnet checks the network and sends the transaction ID to Solana devnet.
Both compare RPC observations with signed instructions. Neither proves consensus.
This command never signs or submits a transaction.`;

function check(ok) {
  if (!ok) throw Error("Invalid input.");
}

function read(path, limit) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    check(stat.isFile() && stat.size > 0 && stat.size <= limit);
    const buf = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const n = readSync(fd, buf, offset, stat.size - offset, offset);
      check(n > 0);
      offset += n;
    }
    check(fstatSync(fd).size === offset);
    return buf;
  } finally {
    closeSync(fd);
  }
}
function json(path, limit = 32 * 1024) {
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(read(path, limit)),
  );
}
function transaction(path) {
  if (!path.toLowerCase().endsWith(".json")) return read(path, 4096);
  const input = json(path);
  const wire = signedBytesFromRecord(input);
  if (Object.hasOwn(input, "signature"))
    check(input.signature === inspectReadiness(wire).transactionId);
  return wire;
}

async function run() {
  const str = { type: "string" };
  const flag = { type: "boolean" };
  const {
    values: v,
    positionals,
    tokens,
  } = parseArgs({
    options: {
      state: str,
      policy: str,
      "output-decimals": str,
      "max-fee": str,
      "max-payer-debit": str,
      record: str,
      "live-devnet": flag,
      help: flag,
    },
    allowPositionals: true,
    tokens: true,
  });
  if (v.help) {
    console.log(help);
    return;
  }
  check(
    tokens.filter((t) => t.kind === "option").length === Object.keys(v).length,
  );
  check(positionals.length === 1 && v.state && v.policy);
  check((v.record !== undefined) !== Boolean(v["live-devnet"]));
  check(/^(0|[1-9][0-9]{0,2})$/.test(v["output-decimals"]));
  const expected = {
    wire: transaction(positionals[0]),
    priorState: json(v.state),
    policy: json(v.policy),
    outputDecimals: Number(v["output-decimals"]),
    maxFeeLamports: v["max-fee"],
    maxPayerDebitLamports: v["max-payer-debit"],
  };
  const result = v["live-devnet"]
    ? await verifyVectorSwapSettlement(expected)
    : inspectVectorSwapSettlement(json(v.record), expected);
  console.log(JSON.stringify(result, null, 2));
}

try {
  await run();
} catch (error) {
  if (error?.code === "QAVVI_NOT_FINALIZED") {
    console.error(
      "No finalized devnet record available. Check RPC history retention.",
    );
    process.exitCode = 3;
  } else {
    console.error(
      "Vector swap reconciliation failed. Check the signed bytes, prior state, limits and RPC evidence. Use --help for usage.",
    );
    process.exitCode = 2;
  }
}
