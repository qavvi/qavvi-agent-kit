// Dependency-free for the browser and CLI. These checks validate the shape
// of an observation. Use the benchmark verifier to check signed transactions.
const genesis = "wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk";
const schemes = ["ed25519", "mlDsa44"];
const stages = ["processed", "confirmed", "finalized"];
const timeoutMs = 60_000;
// Fixed in the v1 benchmark profile. Only verifyBenchmark checks the wire.
const nativeTransferComputeLimit = 20_000;
const nativeTransferLoadedDataLimit = 65_536;
const elapsed = ["acceptMs", "processedMs", "confirmedMs", "finalizedMs"];
const sizes = {
  ed25519: { wireBytes: 215, messageBytes: 150, signatureBytes: 64 },
  mlDsa44: { wireBytes: 3898, messageBytes: 164, signatureBytes: 2420 },
};
const measurements = [
  "signMs",
  "verifyMs",
  ...elapsed,
  "wireBytes",
  "base64Bytes",
  "messageBytes",
  "signatureBytes",
  "feeLamports",
  "computeUnitsConsumed",
];

function check(ok, reason) {
  if (!ok) throw new Error("Invalid Edgenet benchmark " + reason + ".");
}
const nonempty = (s) => typeof s === "string" && s.trim().length > 0;
const address = (s) => nonempty(s) && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
const timestamp = (s) =>
  nonempty(s) &&
  Number.isFinite(Date.parse(s)) &&
  new Date(s).toISOString() === s;
const count = (x) => Number.isSafeInteger(x) && x >= 0;
const duration = (x) =>
  Number.isFinite(x) && x >= 0 && x <= Number.MAX_SAFE_INTEGER;

function validateObservations(a) {
  check(Array.isArray(a.observations), "polls");
  let previous = a.acceptMs;
  for (const poll of a.observations) {
    check(
      previous !== null &&
        duration(poll?.ms) &&
        poll.ms >= previous &&
        poll.ms <= timeoutMs,
      "poll timing",
    );
    previous = poll.ms;
    check(
      poll.status === null
        ? poll.slot === null
        : stages.includes(poll.status) &&
            count(poll.slot) &&
            poll.slot > 0 &&
            (a.status !== "finalized" || poll.slot === a.slot),
      "poll status or slot",
    );
  }
  if (a.status !== "finalized") return;
  // One reply can cross several thresholds. Use its observation time for
  // each, without extrapolating an earlier inclusion or confirmation time.
  for (const [index, stage] of stages.entries()) {
    const poll = a.observations.find((p) => stages.indexOf(p.status) >= index);
    check(poll?.ms === a[stage + "Ms"], "first " + stage + " threshold");
    if (index === 0)
      check(poll.status === a.firstStatus, "first observed status");
  }
  check(
    a.observations.find((p) => p.status === "finalized") ===
      a.observations.at(-1),
    "last poll",
  );
}

function validateAttempt(a, ids) {
  const done = a.status === "finalized";
  check(done || a.status === "failed", "status");
  check(done ? a.error === null : nonempty(a.error), "error field");
  // An interrupted attempt can preserve measurements through any stage.
  const unavailable = (value) => !done && value === null;
  const expected = sizes[a.scheme];
  for (const [name, size] of Object.entries(expected)) {
    check(unavailable(a[name]) || a[name] === size, name);
  }
  const base64Bytes = 4 * Math.ceil(expected.wireBytes / 3);
  check(
    unavailable(a.base64Bytes) || a.base64Bytes === base64Bytes,
    "base64Bytes",
  );
  check(
    unavailable(a.wireBase64) ||
      (typeof a.wireBase64 === "string" && a.wireBase64.length === base64Bytes),
    "encoded wire size",
  );

  if (!unavailable(a.transactionId)) {
    const id = a.transactionId;
    const format =
      a.scheme === "ed25519"
        ? /^[1-9A-HJ-NP-Za-km-z]{64,88}$/
        : /^[a-f0-9]{64}$/;
    check(
      nonempty(id) && format.test(id) && !ids.has(id),
      "or duplicate transaction ID",
    );
    ids.add(id);
  }
  check(unavailable(a.sentAt) || timestamp(a.sentAt), "submission time");
  for (const name of ["signMs", "verifyMs", ...elapsed]) {
    check(unavailable(a[name]) || duration(a[name]), name);
  }
  let previous = a.sentAt === null ? null : 0;
  for (const name of elapsed) {
    check(
      a[name] === null || (previous !== null && a[name] >= previous),
      "stage timing order",
    );
    previous = a[name];
  }
  validateObservations(a);
  check(Object.hasOwn(a, "computeUnitsConsumed"), "compute units");
  if (!done) {
    check(
      a.record === null &&
        a.slot === null &&
        a.feeLamports === null &&
        a.computeUnitsConsumed === null,
      "failed attempt settlement",
    );
    return;
  }
  const meta = a.record?.meta;
  check(
    meta?.err === null &&
      a.record.slot === a.slot &&
      a.record.transaction?.[0] === a.wireBase64 &&
      a.record.transaction[1] === "base64",
    "record",
  );
  check(count(a.feeLamports) && a.feeLamports === meta.fee, "fee");
  if (Object.hasOwn(meta, "loadedAccountsDataSize")) {
    const bytes = meta.loadedAccountsDataSize;
    const limit =
      a.scheme === "mlDsa44" ? nativeTransferLoadedDataLimit : 0xffff_ffff;
    check(
      bytes === null ||
        (count(bytes) && !Object.is(bytes, -0) && bytes <= limit),
      "loaded account data size",
    );
  }
  const units = Object.hasOwn(meta, "computeUnitsConsumed")
    ? meta.computeUnitsConsumed
    : null;
  check(
    a.computeUnitsConsumed === units &&
      (units === null ||
        (count(units) &&
          units > 0 &&
          (a.scheme !== "mlDsa44" || units <= nativeTransferComputeLimit))),
    "compute units",
  );
}

export function validateBenchmark(run) {
  check(
    run?.schema === "qavvi.edgenet.benchmark.v1" &&
      run.network === "edgenet" &&
      run.genesisHash === genesis &&
      run.rpc === "https://edgenet.solana.com",
    "network or schema",
  );
  check(
    count(run.pairs) &&
      run.pairs >= 1 &&
      run.pairs <= 32 &&
      run.lamports === 1_000_000 &&
      run.pollMs === 150 &&
      run.timeoutMs === timeoutMs &&
      run.minSpacingMs === 1000 &&
      run.warmupIterations === 5,
    "configuration",
  );
  check(
    timestamp(run.startedAt) &&
      timestamp(run.finishedAt) &&
      run.startedAt <= run.finishedAt &&
      [run.node, run.platform, run.arch].every(nonempty),
    "run metadata",
  );
  const parties = [run.senders?.ed25519, run.senders?.mlDsa44, run.recipient];
  check(parties.every(address) && new Set(parties).size === 3, "addresses");
  check(
    Array.isArray(run.attempts) && run.attempts.length <= run.pairs * 2,
    "attempts",
  );
  let previous = 0;
  const ids = new Set();
  for (const a of run.attempts) {
    check(count(a?.pair) && a.pair >= 1 && a.pair <= run.pairs, "pair number");
    const position = (a.pair - 1) * 2 + a.order;
    check(
      (a.order === 1 || a.order === 2) &&
        a.scheme === schemes[(a.pair + a.order) % 2] &&
        position > previous,
      "pair order or duplicate attempt",
    );
    previous = position;
    check(
      a.sender === run.senders[a.scheme] &&
        a.recipient === run.recipient &&
        a.lamports === run.lamports,
      "transfer",
    );
    validateAttempt(a, ids);
    check(
      a.sentAt === null ||
        (run.startedAt <= a.sentAt && a.sentAt <= run.finishedAt),
      "submission outside run",
    );
  }
  return run;
}

// The runner stores six decimal places in ms. The midpoint of two readings
// can need a seventh. Avoid exposing floating point noise in paired deltas.
function distribution(values) {
  const n = values.length;
  if (!n) return { n, median: null, p95: null, min: null, max: null };
  values.sort((a, b) => a - b);
  const low = values[Math.floor((n - 1) / 2)];
  const high = values[Math.floor(n / 2)];
  return {
    n,
    median: Number(((low + high) / 2).toFixed(7)),
    p95: values[Math.ceil((95 * n) / 100) - 1], // nearest rank
    min: values[0],
    max: values[n - 1],
  };
}

function routeSummary(run, scheme) {
  const rows = run.attempts.filter((a) => a.scheme === scheme);
  const finalized = rows.filter((a) => a.status === "finalized").length;
  return {
    attempts: rows.length,
    finalized,
    failed: rows.length - finalized,
    missing: run.pairs - rows.length,
    firstStatus: { processed: 0, confirmed: 0, finalized: 0 },
  };
}

export function summarizeBenchmark(run) {
  validateBenchmark(run);
  const rows = Array.from({ length: run.pairs }, () => ({}));
  for (const a of run.attempts) {
    if (a.status === "finalized") rows[a.pair - 1][a.scheme] = a;
  }
  const complete = rows.filter((row) => row.ed25519 && row.mlDsa44);
  const ed25519 = routeSummary(run, "ed25519");
  const mlDsa44 = routeSummary(run, "mlDsa44");
  const delta = {};
  const deltaEdFirst = {};
  const deltaMlFirst = {};
  for (const row of complete) {
    ed25519.firstStatus[row.ed25519.firstStatus]++;
    mlDsa44.firstStatus[row.mlDsa44.firstStatus]++;
  }
  for (const name of measurements) {
    // Use the same pairs on both sides, even for optional RPC fields.
    const matched = complete.filter(
      (row) => row.ed25519[name] !== null && row.mlDsa44[name] !== null,
    );
    ed25519[name] = distribution(matched.map((row) => row.ed25519[name]));
    mlDsa44[name] = distribution(matched.map((row) => row.mlDsa44[name]));
    const difference = (row) =>
      Number((row.mlDsa44[name] - row.ed25519[name]).toFixed(7));
    delta[name] = distribution(matched.map(difference));
    deltaEdFirst[name] = distribution(
      matched.filter((row) => row.ed25519.order === 1).map(difference),
    );
    deltaMlFirst[name] = distribution(
      matched.filter((row) => row.mlDsa44.order === 1).map(difference),
    );
  }
  return {
    pairs: run.pairs,
    completePairs: complete.length,
    incompletePairs: run.pairs - complete.length,
    ed25519,
    mlDsa44,
    delta,
    deltaEdFirst,
    deltaMlFirst,
  };
}
