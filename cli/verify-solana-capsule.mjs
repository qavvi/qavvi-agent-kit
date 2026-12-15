#!/usr/bin/env node
import { open } from "node:fs/promises";
import { verifySolanaCapsule } from "../src/capsules/solana.js";

async function main() {
  const [path, flag, workerPin, ...extra] = process.argv.slice(2);
  if (
    !path ||
    flag !== "--pin" ||
    !/^[0-9a-f]{64}$/.test(workerPin) ||
    (extra.length !== 0 &&
      (extra.length !== 2 || extra[0] !== "--tdx" || !extra[1]))
  )
    throw Error(
      "Usage: npm run capsules:verify -- capsule.json --pin <trusted-worker-fingerprint> [--tdx trusted-measurements.json]",
    );
  let verifyHardware;
  if (extra.length) {
    const { createTdxVerifier } = await import("../src/capsules/tdx.js");
    const measurements = await readJson(extra[1]);
    verifyHardware = createTdxVerifier({ measurements });
  }
  const capsule = await readJson(path);
  const proof = await verifySolanaCapsule({
    capsule,
    workerPin,
    verifyHardware,
  });
  process.stdout.write(
    JSON.stringify({
      verified: true,
      scope: proof.hardwareVerified
        ? "signed-evidence-and-tdx"
        : "signed-evidence-only",
      ...proof,
      expired: Date.now() >= proof.expiresAt,
    }) + "\n",
  );
}

async function readJson(path) {
  const file = await open(path, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65536)
      throw Error("Expected a Capsule JSON file up to 64 KiB.");
    try {
      return JSON.parse(await file.readFile("utf8"));
    } catch {
      throw Error("Invalid Capsule JSON.");
    }
  } finally {
    await file.close();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
