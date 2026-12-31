import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { verifyBenchmark } from "../src/capsules/benchmark.js";

const archive = "benchmarks/edgenet-001.json";
const digest =
  "4889f7e386aea40392b2e7b4d4b926c37533b62c063f2a465a35ba44c3539084";
const read = (path) => readFileSync(new URL("../" + path, import.meta.url));

function originalRun() {
  const bytes = read(archive);
  // Pin the reviewed bytes independently of the manifest. Never echo the
  // contents of a changed file when a check fails.
  assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
  const lines = read("benchmarks/SHA256SUMS").toString().split(/\r?\n/);
  assert.deepEqual(
    lines.filter((line) => line.endsWith("  " + archive)),
    [digest + "  " + archive],
  );
  return JSON.parse(bytes.toString());
}

// Allowlist the public export so extra wallet fields, key arrays, private
// openings or provider diagnostics cannot be added to the reviewed schema.
function fields(value, names) {
  const allowed = names.trim().split(/\s+/);
  assert.ok(
    Object.keys(value).length === allowed.length &&
      allowed.every((name) => Object.hasOwn(value, name)),
    "Unexpected archive fields",
  );
}

test("Edgenet 001 has its published checksum and only public fields", () => {
  const run = originalRun();
  fields(
    run,
    `schema network genesisHash rpc rpcVersion node platform arch startedAt
     finishedAt pairs lamports pollMs timeoutMs minSpacingMs warmupIterations
     senders recipient funding attempts error`,
  );
  fields(run.rpcVersion, "solana-core feature-set");
  fields(run.senders, "ed25519 mlDsa44");
  fields(
    run.funding,
    "airdrop faucetLamports transferLamports transactionId record",
  );
  assert.ok(run.error === null);
  for (const row of run.attempts) {
    fields(
      row,
      `pair order scheme sender recipient lamports transactionId wireBase64
       wireBytes base64Bytes messageBytes signatureBytes signMs verifyMs sentAt
       acceptMs processedMs confirmedMs finalizedMs firstStatus observations
       slot feeLamports computeUnitsConsumed status error record`,
    );
    assert.ok(row.error === null);
    for (const poll of row.observations) fields(poll, "ms status slot");
  }
  for (const { record } of [run.funding, ...run.attempts]) {
    fields(record, "blockTime meta slot transaction transactionIndex version");
    fields(
      record.meta,
      `computeUnitsConsumed costUnits err fee innerInstructions
       loadedAccountsDataSize loadedAddresses logMessages postBalances
       postTokenBalances preBalances preTokenBalances rewards status`,
    );
    fields(record.meta.loadedAddresses, "readonly writable");
    fields(record.meta.status, "Ok");
    assert.ok(record.meta.logMessages === null);
  }
});

test("Edgenet 001 reproduces signed transfers, first observations and paired timings offline", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
  const run = originalRun();
  const report = await verifyBenchmark(run);
  const pinned = await verifyBenchmark(read(archive), {
    expectedSha256: digest,
  });
  assert.equal(Object.hasOwn(report, "archiveSha256"), false);
  assert.deepEqual(pinned, { ...report, archiveSha256: digest });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(report.verification, "offline-snapshot");
  assert.equal(report.verifiedFundingTransfer, true);
  assert.equal(report.rpcFinalizedFundingTransfer, false);
  assert.equal(report.verifiedTransfers, 64);
  assert.equal(report.rpcFinalizedTransfers, 0);
  assert.equal(report.failedAttempts, 0);
  assert.equal(run.lamports, 1_000_000);
  assert.equal(run.funding.record.slot, 845167);
  assert.equal(run.attempts[0].slot, 845179);
  assert.equal(run.attempts.at(-1).slot, 845822);
  const { summary } = report;
  assert.equal(summary.pairs, 32);
  assert.equal(summary.completePairs, 32);
  assert.equal(summary.incompletePairs, 0);
  for (const row of run.attempts) {
    const wire = Buffer.from(row.wireBase64, "base64");
    assert.equal(wire.length, row.scheme === "ed25519" ? 215 : 3898);
    assert.equal(row.feeLamports, 5000);
    assert.equal(row.computeUnitsConsumed, 150);
    assert.equal(row.confirmedMs, row.finalizedMs);
  }

  // The first poll can be empty. firstStatus counts the first nonempty reply.
  const { ed25519, mlDsa44, delta } = summary;
  for (const stats of [ed25519, mlDsa44, delta]) {
    assert.deepEqual(stats.confirmedMs, stats.finalizedMs);
  }
  assert.deepEqual(ed25519.firstStatus, {
    processed: 0,
    confirmed: 0,
    finalized: 32,
  });
  assert.deepEqual(mlDsa44.firstStatus, {
    processed: 2,
    confirmed: 0,
    finalized: 30,
  });
  const first = run.attempts.map((row) => row.observations[0].status);
  assert.equal(first.filter((s) => s === null).length, 8);
  assert.equal(first.filter((s) => s === "processed").length, 2);
  assert.equal(first.filter((s) => s === "finalized").length, 54);
  assert.ok(
    run.attempts.every((row) =>
      row.observations.every((p) => p.status !== "confirmed"),
    ),
  );

  // Each row lists the median and nearest-rank p95 in milliseconds for
  // Ed25519, ML-DSA-44 and the within-pair difference, respectively.
  const timings = {
    signMs: [1.914271, 2.930291, 9.8309585, 29.577375, 7.995625, 27.687708],
    verifyMs: [4.274, 5.577375, 2.9164375, 4.379709, -1.401458, 0.891459],
    acceptMs: [170.0331665, 176.8265, 175.59, 187.325375, 4.392771, 17.071375],
    processedMs: [
      343.848312, 685.353291, 350.6456875, 677.172667, 6.767625, 332.340793,
    ],
    finalizedMs: [
      343.848312, 685.353291, 351.400125, 680.251833, 6.7792705, 339.359792,
    ],
  };
  for (const [metric, expected] of Object.entries(timings)) {
    const observed = [ed25519, mlDsa44, delta].flatMap((stats) => {
      assert.equal(stats[metric].n, 32);
      return [stats[metric].median, stats[metric].p95];
    });
    assert.deepEqual(observed, expected, metric);
  }
  assert.equal(summary.deltaEdFirst.finalizedMs.median, 5.994208);
  assert.equal(summary.deltaMlFirst.finalizedMs.median, 6.835729);
});
