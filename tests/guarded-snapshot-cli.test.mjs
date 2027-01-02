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
import {
  verifyPurchaseFiles,
  verifyPurchaseSnapshotFiles,
} from "../cli/guarded-report.mjs";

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
const run = (input, command = "verify-snapshot") =>
  spawnSync(process.execPath, ["cli/launch-guard.mjs", command, ...input], {
    encoding: "utf8",
  });
const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-snapshot-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const balances = {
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
};

test("verify-snapshot reports an unavailable block time when the fixture omits it", () => {
  assert.equal(hash(readFileSync(order)), orderSha256);
  const { status, stdout, stderr } = run(args);
  assert.equal(status, 0);
  assert.equal(stderr, "");
  const report = JSON.parse(stdout);
  assert.deepEqual(report, {
    ...balances,
    reportedBlockTimeStatus: "unavailable",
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

test("summaries never inherit a position, digest check or fee match from the host", () => {
  const keys = ["transactionIndex", "resultDigestChecked", "exactFeeMatched"];
  const prior = keys.map((key) => Object.getOwnPropertyDescriptor(Object.prototype, key));
  let reads = 0;
  try {
    for (const key of keys) {
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        get() { reads++; return key === "transactionIndex" ? 0 : true; },
      });
    }
    for (const [verify, files] of [
      [verifyPurchaseFiles, args.slice(0, 3)],
      [verifyPurchaseSnapshotFiles, args],
    ]) {
      const report = verify(...files);
      for (const key of keys) assert.ok(!Object.hasOwn(report, key), key);
      assert.deepEqual(verify(...files, balances.resultSha256), {
        ...report, resultDigestChecked: true,
      });
    }
    assert.equal(reads, 0);
  } finally {
    keys.forEach((key, i) => {
      if (prior[i]) Object.defineProperty(Object.prototype, key, prior[i]);
      else delete Object.prototype[key];
    });
  }
});

for (const [command, files, verify] of [
  ["verify", args.slice(0, 3), verifyPurchaseFiles],
  ["verify-snapshot", args, verifyPurchaseSnapshotFiles],
]) {
  const pin = "--result-sha256";
  const digest = balances.resultSha256;
  const reject = (input) => {
    const { status, stdout, stderr } = run(input, command);
    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, /^(Could not verify the guarded purchase|Usage: qavvi-launch-guard )/);
    assert.doesNotMatch(stderr, /private-|\.json:|\b[0-9a-f]{64}\b|\n +at /);
  };

  test(command + " can require the exact saved report, including its final newline", (t) => {
    const baseline = verify(...files);
    assert.ok(!Object.hasOwn(baseline, "resultDigestChecked"));
    const pinned = run([...files, pin, digest], command);
    assert.equal(pinned.status, 0, pinned.stderr);
    assert.equal(pinned.stderr, "");
    assert.deepEqual(JSON.parse(pinned.stdout), { ...baseline, resultDigestChecked: true });

    const path = join(scratch(t), "private-result.json");
    const changed = files.with(1, path);
    const text = readFileSync(result, "utf8") + "\n";
    writeFileSync(path, text);
    assert.deepEqual(verify(...changed), { ...baseline, resultSha256: hash(text) });
    reject([...changed, pin, digest]);
    assert.deepEqual(verify(...changed, hash(text)), {
      ...baseline, resultSha256: hash(text), resultDigestChecked: true,
    });

    // Even a trusted file digest cannot override inconsistent payment amounts.
    const invalid = JSON.parse(text);
    invalid.meta.postBalances[0]++;
    const bad = JSON.stringify(invalid);
    writeFileSync(path, bad);
    reject([...changed, pin, hash(bad)]);
  });

  test(command + " rejects incorrect, incomplete and misplaced result pins", () => {
    for (const extra of [[undefined], [null], [""], [digest, digest]])
      assert.throws(() => verify(...files, ...extra));
    for (const tail of [
      [pin], [pin, "private-value"], [pin, digest.slice(1)],
      [pin, digest.toUpperCase()], [pin, orderSha256],
      [pin, digest, pin, digest], ["--sha256", digest],
    ]) reject([...files, ...tail]);
    reject([pin, digest, ...files]);
  });
}

test("required block time is a pinned snapshot check only", (t) => {
  const flag = "--require-block-time";
  const pin = "--result-sha256";
  const path = join(scratch(t), "private-time.json");
  const record = JSON.parse(readFileSync(result));
  const { now } = JSON.parse(bytes);
  const files = args.with(1, path);
  const reject = (input, command) => {
    const reply = run(input, command);
    assert.equal(reply.status, 1);
    assert.equal(reply.stdout, "");
    assert.doesNotMatch(reply.stderr, /private-time|[0-9a-f]{64}|1800000000/);
  };
  reject([...args, pin, balances.resultSha256, flag]);
  for (const blockTime of [null, now - 1, now]) {
    const text = JSON.stringify({ ...record, blockTime });
    writeFileSync(path, text);
    const pinned = [...files, pin, hash(text)];
    if (blockTime !== now) {
      reject([...pinned, flag]);
      continue;
    }
    const checked = run([...pinned, flag]);
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(checked.stderr, "");
    assert.deepEqual(JSON.parse(checked.stdout), {
      ...verifyPurchaseSnapshotFiles(...files, hash(text)), blockTimeRequired: true,
    });
    reject([...files, flag]);
    reject([...files, flag, pin, hash(text)]);
    reject([...files, pin, balances.resultSha256, flag]);
    reject([...pinned, flag, flag]);
    reject([...files.slice(0, 3), pin, hash(text), flag], "verify");
  }
});

test("the file reader compares the result digest before decoding untrusted JSON", (t) => {
  const path = join(scratch(t), "private-malformed.json");
  writeFileSync(path, "{");
  assert.throws(
    () => verifyPurchaseFiles(order, path, orderSha256, balances.resultSha256),
    { message: "Guarded purchase evidence mismatch." },
  );
  assert.throws(() => verifyPurchaseFiles(order, path, orderSha256, hash("{")), SyntaxError);
});

test("a result pin catches a different permitted slot without weakening snapshot checks", (t) => {
  const path = join(scratch(t), "private-slot.json");
  const text = JSON.stringify({ ...JSON.parse(readFileSync(result)), slot: 1001 });
  writeFileSync(path, text);
  const changed = args.with(1, path);
  const purchase = changed.slice(0, 3);
  assert.equal(verifyPurchaseFiles(...purchase).slot, 1001);
  assert.throws(() => verifyPurchaseFiles(...purchase, balances.resultSha256));
  assert.equal(verifyPurchaseFiles(...purchase, hash(text)).slot, 1001);
  assert.throws(() => verifyPurchaseSnapshotFiles(...changed, hash(text)));
});

test("verify-snapshot distinguishes matching and null block times", (t) => {
  const file = join(scratch(t), "report.json");
  const record = JSON.parse(readFileSync(result, "utf8"));
  const baseline = verifyPurchaseSnapshotFiles(...args);
  for (const [blockTime, reportedBlockTimeStatus] of [
    [null, "unavailable"],
    [baseline.now, "matched"],
    [String(baseline.now), "matched"],
  ]) {
    const text = JSON.stringify({ ...record, blockTime });
    writeFileSync(file, text);
    const { status, stdout, stderr } = run(args.with(1, file));
    assert.equal(status, 0);
    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), {
      ...baseline,
      resultSha256: hash(text),
      reportedBlockTimeStatus,
    });
  }
});

test("a conflicting block time rejects only the snapshot and leaves verify unchanged", (t) => {
  const file = join(scratch(t), "private-report.json");
  const record = JSON.parse(readFileSync(result, "utf8"));
  const blockTime = JSON.parse(bytes).now - 1;
  const text = JSON.stringify({ ...record, blockTime });
  writeFileSync(file, text);
  const input = args.with(1, file);
  const rejected = run(input);
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, "");
  assert.match(
    rejected.stderr,
    /^Could not verify the guarded purchase snapshot\./,
  );
  assert.ok(!rejected.stderr.includes(file));
  const { status, stdout, stderr } = run(input.slice(0, 3), "verify");
  assert.equal(status, 0);
  assert.equal(stderr, "");
  assert.deepEqual(JSON.parse(stdout), {
    ...balances,
    resultSha256: hash(text),
  });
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
