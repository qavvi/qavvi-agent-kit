// Opt in with node --test tests/live/watch-swap.mjs from the Agent Kit root.
// This uses public devnet and a synthetic sender. No signing or submission.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

const pin = "eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3";
const run = async (...args) => {
  const { stdout } = await promisify(execFile)(process.execPath, args, {
    timeout: 75_000,
  });
  return JSON.parse(stdout);
};
test("verify an exported price watch receipt in a separate process", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "capsule-watch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "capsule.json");
  const result = await run(
    "examples/solana/watch-swap.mjs",
    "WSOL-USDC",
    "500000",
    "1",
    "--proof",
    file,
  );
  assert.equal(result.authorizesSigning, false);
  assert.equal(result.hardwareVerified, true);
  assert.equal(result.workerPin, pin);
  assert.equal((await stat(file)).mode & 0o077, 0);
  const doc = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(doc).sort(), [
    "attestation",
    "binding",
    "evidence",
    "version",
  ]);
  const verify = () =>
    run(
      "cli/verify-solana-capsule.mjs",
      file,
      "--pin",
      pin,
      "--tdx",
      "docs/tdx/qavvi-tdx-measurements-" + pin + ".json",
    );
  const proof = await verify();
  assert.equal(proof.hardwareVerified, true);
  assert.equal(proof.verified, true);
  assert.equal(proof.reviewId, result.reviewId);
  doc.evidence.receipt.id = "f".repeat(64);
  await writeFile(file, JSON.stringify(doc));
  await assert.rejects(verify(), { code: 1 });
});
