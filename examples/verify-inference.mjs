#!/usr/bin/env node
import { createHash } from "node:crypto";
import { constants, open, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import dcap from "@phala/dcap-qvl";
import { verifyEvidence } from "../shared/sealed.js";
import { createTdxVerifier } from "../src/capsules/tdx-verify.js";
import { inferenceReportData, model } from "../src/inference/worker.js";

const usage =
  "node examples/verify-inference.mjs record.json --pin pin.txt --measurements measurements.json [--collateral intel.json | --save-collateral intel.json]";
const flags = ["--pin", "--measurements", "--collateral", "--save-collateral"];
const registers = [
  "mrTd",
  "rtMr0",
  "rtMr1",
  "rtMr2",
  "rtMr3",
  "mrConfigId",
  "mrOwner",
  "mrOwnerConfig",
];
const requireValid = (ok) => {
  if (!ok) throw Error("Invalid inference evidence.");
};

function fields(obj, keys) {
  return (
    obj &&
    Object.getPrototypeOf(obj) === Object.prototype &&
    Object.keys(obj).length === keys.length &&
    keys.every((k) => Object.hasOwn(obj, k))
  );
}

async function read(path, limit) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const stat = await file.stat();
    requireValid(stat.isFile() && stat.size > 0 && stat.size <= limit);
    const chunks = [];
    let size = 0;
    for await (const chunk of file.createReadStream({
      autoClose: false,
      end: stat.size,
    })) {
      size += chunk.length;
      requireValid(size <= stat.size);
      chunks.push(chunk);
    }
    requireValid(size === stat.size);
    return new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
    );
  } finally {
    await file.close();
  }
}

async function readEvidence(path, limit) {
  const text = await read(path, limit);
  const value = JSON.parse(text);
  // v1 has only ASCII identifiers, encoded bytes and integers. Reject
  // duplicate fields and noncanonical spellings even if JSON.parse accepts them.
  requireValid(JSON.stringify(value) === text.replace(/[ \r\n\t]/g, ""));
  return value;
}

export async function verifyInferenceFiles([path, ...args]) {
  const options = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const [flag, value] = [args[i], args[i + 1]];
    if (
      !flags.includes(flag) ||
      options.has(flag) ||
      !value ||
      value.startsWith("--")
    )
      throw Error(usage);
    options.set(flag, value);
  }
  const offline = options.get("--collateral");
  const save = options.get("--save-collateral");
  if (
    !path ||
    path.startsWith("--") ||
    !options.has("--pin") ||
    !options.has("--measurements") ||
    (save && offline)
  )
    throw Error(usage);

  // Trust comes only from the operator's separate files. A record can
  // neither supply a pin nor choose where this verifier obtains collateral.
  const pin = (await read(options.get("--pin"), 66)).replace(/\r?\n$/, "");
  requireValid(/^[0-9a-f]{64}$/.test(pin));
  const measurements = await readEvidence(options.get("--measurements"), 4096);
  requireValid(fields(measurements, registers));
  const record = await readEvidence(path, 65536);
  requireValid(
    fields(record, ["version", "manifest", "receipt", "attestation"]) &&
      record.version === "qavvi-inference-record-v1" &&
      fields(record.attestation, ["nonce", "quote"]),
  );
  const { manifest, receipt, attestation } = record;
  requireValid(manifest?.mode === "private-worker" && manifest.model === model);
  await verifyEvidence({ manifest, receipt }, pin);
  requireValid(receipt.issuedAt <= Date.now() + 15000);
  const reportData = inferenceReportData(manifest, attestation.nonce);
  requireValid(typeof attestation.quote === "string");
  const quote = Buffer.from(attestation.quote, "base64");
  requireValid(quote.toString("base64") === attestation.quote);

  let collateral;
  const verifyHardware = createTdxVerifier({
    measurements,
    async loadCollateral(raw) {
      collateral = offline
        ? JSON.parse(await read(offline, 2 * 1024 * 1024))
        : await dcap.getCollateralFromPcs(Buffer.from(raw), {
            timeoutMs: 10000,
          });
      return collateral;
    },
  });
  requireValid((await verifyHardware({ quote, reportData })) === true);
  if (save)
    await writeFile(save, JSON.stringify(collateral) + "\n", {
      flag: "wx",
      mode: 0o600,
    });

  return {
    verified: true,
    scope: "signed-ciphertext-hashes-and-tdx",
    model,
    workerPin: pin,
    keyFingerprint: createHash("sha256")
      .update(Buffer.from(manifest.kemKey, "base64"))
      .digest("hex"),
    requestHash: receipt.requestHash,
    responseHash: receipt.responseHash,
    issuedAt: receipt.issuedAt,
    collateral: offline ? "local" : "intel-pcs",
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  verifyInferenceFiles(process.argv.slice(2)).then(
    (proof) => console.log(JSON.stringify(proof)),
    (error) => {
      // Avoid echoing paths, untrusted JSON, or library errors.
      console.error(
        error.message === usage
          ? usage
          : "Verification failed. Check the record, independent trust files, Intel collateral and system clock.",
      );
      process.exitCode = 1;
    },
  );
}
