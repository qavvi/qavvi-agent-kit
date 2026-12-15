#!/usr/bin/env node
import { open } from "node:fs/promises";
import { verifySolanaCapsule } from "../src/capsules/solana.js";

async function main() {
  const [path, flag, workerPin, ...extra] = process.argv.slice(2);
  if (
    !path ||
    flag !== "--pin" ||
    !/^[0-9a-f]{64}$/.test(workerPin) ||
    extra.length
  )
    throw Error(
      "Usage: npm run capsules:verify -- capsule.json --pin <trusted-worker-fingerprint>",
    );
  const file = await open(path, "r");
  let capsule;
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 65536)
      throw Error("Expected a Capsule JSON file up to 64 KiB.");
    try {
      capsule = JSON.parse(await file.readFile("utf8"));
    } catch {
      throw Error("Invalid Capsule JSON.");
    }
  } finally {
    await file.close();
  }
  const proof = await verifySolanaCapsule({ capsule, workerPin });
  process.stdout.write(
    JSON.stringify({
      verified: true,
      scope: "signed-evidence-only",
      ...proof,
      expired: Date.now() >= proof.expiresAt,
    }) + "\n",
  );
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
