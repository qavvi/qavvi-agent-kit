import assert from "node:assert/strict";
import test from "node:test";
import { summarizeBenchmark, validateBenchmark } from "./benchmark-stats.mjs";

// Synthetic observations for arithmetic and shape tests only. These bytes
// are deliberately not signed transactions or examples of network evidence.
function sample(pairs = 1) {
  const run = {
    schema: "qavvi.edgenet.benchmark.v1",
    network: "edgenet",
    genesisHash: "wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk",
    rpc: "https://edgenet.solana.com",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T01:00:00.000Z",
    pairs,
    lamports: 1_000_000,
    pollMs: 150,
    timeoutMs: 60_000,
    minSpacingMs: 1000,
    warmupIterations: 5,
    node: "v22",
    platform: "linux",
    arch: "x64",
    senders: { ed25519: "a".repeat(43), mlDsa44: "b".repeat(43) },
    recipient: "c".repeat(43),
    attempts: [],
  };
  for (let pair = 1; pair <= pairs; pair++) {
    for (const order of [1, 2]) {
      const legacy = (pair % 2 === 1) === (order === 1);
      const scheme = legacy ? "ed25519" : "mlDsa44";
      const slot = 100 + run.attempts.length;
      const wireBase64 = "A".repeat(legacy ? 287 : 5199) + "=";
      const sentAt = new Date(
        Date.parse(run.startedAt) + run.attempts.length * 2000,
      ).toISOString();
      const feeLamports = 5000;
      const computeUnitsConsumed = 150;
      run.attempts.push({
        pair,
        order,
        scheme,
        sender: run.senders[scheme],
        recipient: run.recipient,
        lamports: run.lamports,
        transactionId: legacy
          ? "a".repeat(84) + "123456789ABCDEFGHJKLMNPQRSTUVWXYZ"[pair]
          : pair.toString(16).padStart(64, "0"),
        wireBase64,
        wireBytes: legacy ? 215 : 3898,
        base64Bytes: wireBase64.length,
        messageBytes: legacy ? 150 : 164,
        signatureBytes: legacy ? 64 : 2420,
        signMs: pair * (legacy ? 1 : 2),
        verifyMs: 0.123456,
        sentAt,
        acceptMs: 100,
        firstStatus: "processed",
        processedMs: 400,
        confirmedMs: 600,
        finalizedMs: 800,
        observations: [
          { ms: 200, status: null, slot: null },
          { ms: 400, status: "processed", slot },
          { ms: 600, status: "confirmed", slot },
          { ms: 800, status: "finalized", slot },
        ],
        slot,
        feeLamports,
        computeUnitsConsumed,
        status: "finalized",
        error: null,
        record: {
          slot,
          transaction: [wireBase64, "base64"],
          meta: { err: null, fee: feeLamports, computeUnitsConsumed },
        },
      });
    }
  }
  return run;
}

test("paired differences use ML-DSA-44 minus Ed25519 in both submission orders", () => {
  const run = sample(3);
  for (const row of run.attempts) {
    const values = row.scheme === "ed25519" ? [1, 2, 10] : [4, 1, 9];
    row.signMs = values[row.pair - 1];
  }
  const original = structuredClone(run);
  const summary = summarizeBenchmark(run);
  assert.deepEqual(run, original);
  assert.equal(summary.completePairs, 3);
  assert.equal(summary.ed25519.signMs.median, 2);
  assert.equal(summary.mlDsa44.signMs.median, 4);
  assert.deepEqual(summary.delta.signMs, {
    n: 3,
    median: -1,
    p95: 3,
    min: -1,
    max: 3,
  });
  assert.equal(summary.deltaEdFirst.signMs.median, 1);
  assert.equal(summary.deltaMlFirst.signMs.median, -1);
  assert.equal(summary.mlDsa44.feeLamports.median, 5000);
  assert.equal(summary.delta.feeLamports.median, 0);
  assert.equal(summary.delta.wireBytes.median, 3683);
  assert.equal(summary.delta.base64Bytes.median, 4912);
});

test("nearest-rank p95 and midpoint median preserve small timing differences", () => {
  const run = sample(20);
  for (const row of run.attempts) {
    if (row.scheme === "mlDsa44" && row.pair > 10) row.verifyMs += 0.000001;
  }
  const summary = summarizeBenchmark(run);
  assert.deepEqual(summary.ed25519.signMs, {
    n: 20,
    median: 10.5,
    p95: 19,
    min: 1,
    max: 20,
  });
  assert.equal(summary.delta.verifyMs.median, 0.0000005);
  assert.equal(summary.delta.verifyMs.p95, 0.000001);
});

test("failed and unattempted transfers are counted separately and never imputed", () => {
  const run = sample(3);
  run.attempts.length = 4;
  const failed = run.attempts[3];
  Object.assign(failed, {
    status: "failed",
    error: "Timeout",
    finalizedMs: null,
    slot: null,
    feeLamports: null,
    computeUnitsConsumed: null,
    record: null,
  });
  failed.observations.pop();
  const summary = summarizeBenchmark(run);
  assert.equal(summary.pairs, 3);
  assert.equal(summary.completePairs, 1);
  assert.equal(summary.incompletePairs, 2);
  assert.equal(summary.ed25519.attempts, 2);
  assert.equal(summary.ed25519.failed, 1);
  assert.equal(summary.ed25519.missing, 1);
  assert.equal(summary.mlDsa44.finalized, 2);
  assert.equal(summary.mlDsa44.signMs.n, 1);
  assert.equal(summary.deltaMlFirst.signMs.n, 0);
  assert.equal(summary.mlDsa44.signMs.median, 2);
  run.attempts = [];
  const empty = summarizeBenchmark(run);
  assert.equal(empty.completePairs, 0);
  assert.equal(empty.mlDsa44.missing, 3);
  assert.deepEqual(empty.delta.signMs, {
    n: 0,
    median: null,
    p95: null,
    min: null,
    max: null,
  });
});

test("the native transfer profile bounds compute even when both fields agree", () => {
  const run = sample();
  const [legacy, native] = run.attempts;
  legacy.computeUnitsConsumed =
    legacy.record.meta.computeUnitsConsumed = 20_001;
  native.computeUnitsConsumed =
    native.record.meta.computeUnitsConsumed = 20_000;
  assert.equal(
    summarizeBenchmark(run).ed25519.computeUnitsConsumed.max,
    20_001,
  );
  native.computeUnitsConsumed =
    native.record.meta.computeUnitsConsumed = 20_001;
  assert.throws(() => validateBenchmark(run), /compute/);
  assert.throws(() => summarizeBenchmark(run), /compute/);
});

test("the profile checks optional loaded bytes without changing the statistics", () => {
  const run = sample();
  const [legacy, native] = run.attempts.map((row) => row.record.meta);
  const expected = summarizeBenchmark(run);
  Object.setPrototypeOf(native, { loadedAccountsDataSize: 65_537 });
  assert.deepEqual(summarizeBenchmark(run), expected);
  legacy.loadedAccountsDataSize = 0xffff_ffff;
  for (const bytes of [null, 0, 65_536]) {
    native.loadedAccountsDataSize = bytes;
    assert.deepEqual(summarizeBenchmark(run), expected);
  }
  native.loadedAccountsDataSize = 65_537;
  assert.throws(() => summarizeBenchmark(run), /loaded account/);
  native.loadedAccountsDataSize = null;
  for (const bytes of [undefined, -0, -1, 1.5, "1", 0x1_0000_0000]) {
    legacy.loadedAccountsDataSize = bytes;
    assert.throws(() => validateBenchmark(run), /loaded account/);
  }
});

test("a missing compute count excludes only that measurement on both routes", () => {
  const run = sample(2);
  const row = run.attempts[0];
  row.computeUnitsConsumed = null;
  delete row.record.meta.computeUnitsConsumed;
  Object.setPrototypeOf(row.record.meta, { computeUnitsConsumed: 150 });
  const summary = summarizeBenchmark(run);
  for (const stats of [summary.ed25519, summary.mlDsa44, summary.delta]) {
    assert.equal(stats.computeUnitsConsumed.n, 1);
    assert.equal(stats.confirmedMs.n, 2);
  }
  delete row.computeUnitsConsumed;
  Object.setPrototypeOf(row, { computeUnitsConsumed: null });
  assert.throws(() => validateBenchmark(run), /compute/);
});

test("a first poll at finalized observes all three thresholds at once", () => {
  const run = sample();
  const row = run.attempts[0];
  row.observations = [row.observations.at(-1)];
  row.firstStatus = "finalized";
  row.processedMs = row.confirmedMs = row.finalizedMs;
  const summary = summarizeBenchmark(run);
  assert.deepEqual(summary.ed25519.firstStatus, {
    processed: 0,
    confirmed: 0,
    finalized: 1,
  });
  assert.equal(summary.ed25519.processedMs.median, 800);
  assert.equal(summary.delta.confirmedMs.median, -200);
});

test("validation rejects invalid samples before aggregation", () => {
  const changeRow = (fields) => (run) => Object.assign(run.attempts[0], fields);
  for (const mutate of [
    (run) => Object.assign(run, { network: "mainnet" }),
    (run) => Object.assign(run, { genesisHash: "bad" }),
    (run) => Object.assign(run, { rpc: run.rpc + "/untrusted" }),
    (run) => Object.assign(run, { pairs: 0 }),
    (run) => Object.assign(run, { pollMs: 0 }),
    (run) => run.attempts.splice(1, 1, run.attempts[0]),
    (run) => changeRow({ transactionId: run.attempts[3].transactionId })(run),
    changeRow({ order: 2 }),
    changeRow({ lamports: 1 }),
    changeRow({ wireBytes: 3898 }),
    changeRow({ signMs: -1 }),
    changeRow({ verifyMs: NaN }),
    changeRow({ feeLamports: "5000" }),
    changeRow({ feeLamports: 5001 }),
    changeRow({ computeUnitsConsumed: null }),
    changeRow({ processedMs: 0 }),
    changeRow({ confirmedMs: 599 }),
    changeRow({ firstStatus: "confirmed" }),
    (run) => run.attempts[0].observations[1].slot++,
    (run) => run.attempts[0].observations.pop(),
  ]) {
    const run = sample(2);
    mutate(run);
    assert.throws(
      () => validateBenchmark(run),
      /Invalid Edgenet benchmark/,
      String(mutate),
    );
    assert.throws(() => summarizeBenchmark(run), /Invalid Edgenet benchmark/);
  }
});
