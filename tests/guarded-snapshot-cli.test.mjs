import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { verifyPurchaseSnapshotFiles } from "../cli/guarded-report.mjs";

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const orderSha256 =
  "2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083";
// From the compiled Launch Guard ELF used for the synthetic SPL rehearsal.
const programSha256 =
  "df4b17fec084fa2e8d21bb49bcd753bbdb2ab00bdcc7805e452f57c53a8b3b5b";
const base = resolve("examples/solana/launch-guard", orderSha256);
const order = base + ".order.json";
const result = base + ".result.json";
const snapshot = base + ".snapshot.json";
const bytes = readFileSync(snapshot);
const snapshotSha256 = hash(bytes);
const args = [
  order,
  result,
  orderSha256,
  snapshot,
  snapshotSha256,
  programSha256,
];
const run = (input) =>
  spawnSync(
    process.execPath,
    ["cli/launch-guard.mjs", "verify-snapshot", ...input],
    {
      encoding: "utf8",
    },
  );
const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("verify-snapshot prints only pinned digests, accounting and observed lock fields", () => {
  assert.equal(hash(readFileSync(order)), orderSha256);
  const { status, stdout, stderr } = run(args);
  assert.equal(status, 0);
  assert.equal(stderr, "");
  const report = JSON.parse(stdout);
  assert.deepEqual(report, {
    orderSha256,
    resultSha256: hash(readFileSync(result)),
    version: 2,
    scope: "reported-balances",
    feeFreeRehearsal: true,
    signaturesVerified: true,
    reportedBalancesMatch: true,
    executionVerified: false,
    finalityVerified: false,
    custodyVerified: false,
    slot: 1000,
    feeLamports: "0",
    buyerDebitLamports: "20000000",
    lamports: "20000000",
    amount: "1000000",
    decimals: 6,
    vaultBalance: "50000000",
    minLocked: "50000000",
    snapshotMatched: true,
    snapshotSha256,
    programSha256,
    programExecutionVerified: false,
    locked: "50000000",
    pendingAmount: "0",
    horizonEnd: 1800003600,
    now: 1800000000,
    nonce: "0",
    executeAfter: 0,
  });
  const summary = verifyPurchaseSnapshotFiles(...args);
  assert.ok(Object.isFrozen(summary));
  assert.deepEqual(summary, report);
});

test("verify-snapshot requires all three independent pins and never downgrades to verify", () => {
  for (const input of [
    ...[2, 4, 5].map((index) => args.with(index, "0".repeat(64))),
    args.slice(0, 3),
    args.slice(0, -1),
    [...args, "private-extra"],
  ]) {
    const { status, stdout, stderr } = run(input);
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(
      stderr,
      /^(Could not verify the guarded purchase snapshot\.|Usage: qavvi-launch-guard )/,
    );
    assert.ok(!stderr.includes(base) && !stderr.includes("private-extra"));
  }
});

test("snapshot reader rejects links, malformed or oversized bytes and hides errors", (t) => {
  const dir = scratch(t);
  const reject = (input) =>
    assert.throws(() => verifyPurchaseSnapshotFiles(...input), {
      message: "Could not verify the local guarded purchase snapshot.",
    });
  for (const index of [0, 1, 3]) {
    const link = join(dir, "linked-" + index);
    symlinkSync(args[index], link);
    reject(args.with(index, link));
  }
  reject(args.with(3, dir));
  const file = join(dir, "private-filename.json");
  const input = args.with(3, file);
  const { status, stdout, stderr } = run(input);
  assert.equal(status, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /^Could not verify the guarded purchase snapshot\./);
  assert.ok(!stderr.includes(dir) && !stderr.includes("private-filename"));
  writeFileSync(file, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]));
  reject(input);
  for (const invalid of [
    Buffer.from([0xff]),
    Buffer.alloc(65537, 32),
    '{"private-provider-text":',
    bytes.toString().replace('"slot":1000', '"slot":999,"slot":1000'),
  ]) {
    writeFileSync(file, invalid);
    reject(input.with(4, hash(invalid)));
  }
});

test("snapshot verification keeps provider logs local and rejects ambiguous report JSON", (t) => {
  const file = join(scratch(t), "private-report.json");
  const record = JSON.parse(readFileSync(result, "utf8"));
  record.meta.logMessages = ['Untrusted  message "private"'];
  const text = JSON.stringify(record);
  writeFileSync(file, text);
  const input = args.with(1, file);
  const { status, stdout, stderr } = run(input);
  assert.equal(status, 0);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), {
    ...verifyPurchaseSnapshotFiles(...args),
    resultSha256: hash(text),
  });
  writeFileSync(file, text.replace('"slot":1000', '"slot":999,"slot":1000'));
  assert.throws(() => verifyPurchaseSnapshotFiles(...input));
});
