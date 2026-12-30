import { createHash } from "node:crypto";
import { lstatSync, realpathSync } from "node:fs";
import { parseArgs } from "node:util";
import * as kit from "@solana/kit";
import * as web3 from "@solana/web3.js";
import { readPacket } from "../../../cli/vote-input.mjs";
import { inspectReadiness } from "../../../src/capsules/readiness.js";
import { verifyWalletCompatibility } from "../../../src/capsules/wallet-lab.js";

const usage = "Usage: node check.mjs <signed-v2.bin> [options]";
const help = `${usage}
  --expect-id ID             Check the signed v2 message ID
  --transaction-sha256 HEX  Check the entire signed binary, including signatures
  --require-transaction-id  Fail if --expect-id is missing
  --require-evidence-pins   Fail if --transaction-sha256 is missing
Both values use 64 lowercase hex digits. Use a single regular file for pins.`;

function pin(value, required) {
  if (value === undefined && !required) return;
  if (!/^[0-9a-f]{64}$/.test(value ?? "")) throw Error();
  return value;
}

function parse(args) {
  const { positionals, values, tokens } = parseArgs({
    args,
    options: {
      "expect-id": { type: "string" },
      "transaction-sha256": { type: "string" },
      "require-transaction-id": { type: "boolean" },
      "require-evidence-pins": { type: "boolean" },
    },
    strict: true,
    allowPositionals: true,
    tokens: true,
  });
  const names = tokens.filter((t) => t.kind === "option").map((t) => t.name);
  if (positionals.length !== 1 || new Set(names).size !== names.length)
    throw Error();
  return {
    path: positionals[0],
    id: pin(values["expect-id"], values["require-transaction-id"]),
    digest: pin(values["transaction-sha256"], values["require-evidence-pins"]),
  };
}

function fail(code, message) {
  console.error(message);
  process.exitCode = code;
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.error(help);
  let options;
  try {
    options = parse(args);
  } catch {
    return fail(2, usage);
  }
  const { path, id, digest } = options;
  let wire;
  try {
    if (id || digest) {
      const file = lstatSync(path, { bigint: true });
      if (!file.isFile() || file.nlink !== 1n)
        return fail(2, "Expected one regular file with no links.");
      wire = readPacket(path, 8192, file);
    } else {
      // Retain support for links when comparing without external pins.
      wire = readPacket(realpathSync(path), 8192);
    }
  } catch {
    return fail(2, "Expected a local file containing 1 to 8192 bytes.");
  }
  if (digest && createHash("sha256").update(wire).digest("hex") !== digest)
    return fail(1, "Transaction file digest mismatch.");
  try {
    // Check the signed message before invoking either preview. Passing an SDK
    // migration policy here would also gate a future all-ML signer projection.
    if (id && inspectReadiness(wire).transactionId !== id)
      return fail(1, "Signed transaction ID mismatch.");
    const report = await verifyWalletCompatibility(wire, { kit, web3 });
    if (digest) report.transactionPinned = true;
    if (id) report.expectedTransactionIdMatched = true;
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const stage = message.startsWith("Solana Kit")
      ? "Kit"
      : message.startsWith("Solana web3.js")
        ? "web3.js"
        : "Capsules";
    fail(1, "Wallet compatibility check failed in " + stage + ".");
  }
}

await main(process.argv.slice(2));
