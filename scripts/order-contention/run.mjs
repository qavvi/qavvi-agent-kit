// This offline benchmark accepts no operational inputs or output paths.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openPaymentOrderStore } from "qavvi-agent-kit/solana/order-store";
import { fixture, offline } from "./fixtures.mjs";

const full = process.argv[2] === "--full";
if (process.argv.length !== (full ? 3 : 2)) {
  console.log(
    JSON.stringify({
      ok: false,
      error: "usage: node scripts/order-contention/run.mjs [--full]",
    }),
  );
  process.exit(2);
}

offline();
process.umask(0o077);
const workers = full ? 4 : 2,
  orders = full ? 128 : 4,
  payments = full ? 32 : 2;
const report = {
  ok: false,
  mode: full ? "full" : "smoke",
  workers,
  orders,
  payments,
  offline: true,
  hardwareSimulated: true,
  rpcSimulated: true,
  submitted: false,
  claimBarriers: 0,
  restarts: { reserved: 0, paid: 0 },
  stages: {},
  unexpected: 0,
};
const started = performance.now();
const pool = [];
const deadline = new AbortController();
const cancel = () => deadline.abort();
const timer = setTimeout(cancel, full ? 180000 : 45000);
const limit = () => AbortSignal.any([deadline.signal, AbortSignal.timeout(15000)]);
let phase = "startup",
  dir,
  store;
process.on("SIGINT", cancel);
process.on("SIGTERM", cancel);

async function launch(index) {
  deadline.signal.throwIfAborted();
  const child = fork(new URL("./worker.mjs", import.meta.url), [], {
    execArgv: [],
    cwd: dir,
    env: { LANG: "C" },
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const worker = { index, child, closing: false };
  pool[index] = worker;
  child.once("error", cancel);
  // A failed spawn can emit error then close without ever emitting exit.
  worker.exited = new Promise((resolve) =>
    child.once("close", (code, signal) => {
      if (!worker.closing) cancel();
      resolve({ code, signal });
    }),
  );
  const [response] = await once(child, "message", { signal: limit() });
  assert.equal(response.ready, true);
  return worker;
}

// Only signal children created in this process. Always reap before removing
// their database. A stalled cooperative shutdown gets a bounded grace period.
async function stop(worker, force) {
  const { child, exited } = worker;
  worker.closing = true;
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return exited;
  if (force || !child.connected) child.kill("SIGKILL");
  else child.send({ op: "close", start: 0n });
  const fallback = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }, 2000);
  try {
    return await exited;
  } finally {
    clearTimeout(fallback);
  }
}

async function dispatch(group, message) {
  deadline.signal.throwIfAborted();
  const start = process.hrtime.bigint() + 10_000_000n;
  const signal = limit();
  return Promise.all(
    group.map(async ({ child }) => {
      const result = once(child, "message", { signal });
      child.send({ ...message, start }, (error) => {
        if (error) cancel();
      });
      return (await result)[0];
    }),
  );
}

// Steps are checked per order, not just in aggregate. A missing credit and
// a duplicate credit on another order can never cancel one another out.
const times = new Map();
async function step(name, job, expected, group = pool) {
  phase = name;
  let results = await dispatch(group, job);
  if (job.op === "claim") {
    assert(results.every((r) => r.gate === true));
    report.claimBarriers++;
    results = await dispatch(group, { op: "release" });
  }
  const summary = (report.stages[name] ??= {
    attempts: 0,
    orders: 0,
    wins: 0,
    winningOrders: 0,
    refused: 0,
    sqliteBusy: 0,
    unexpected: 0,
  });
  const samples = times.get(name) ?? [];
  times.set(name, samples);
  summary.orders++;
  const winners = [];
  for (const [i, { outcome, ms }] of results.entries()) {
    assert(Number.isFinite(ms) && ms >= 0);
    samples.push(ms);
    summary.attempts++;
    if (outcome === "won") winners.push(group[i]);
    if (outcome === "refused") summary.refused++;
    if (outcome === "busy") summary.sqliteBusy++;
    if (outcome !== expected && !(expected === "won" && outcome === "refused")) {
      summary.unexpected++;
      report.unexpected++;
    }
  }
  summary.wins += winners.length;
  if (winners.length) summary.winningOrders++;
  assert.equal(summary.unexpected, 0);
  assert.equal(winners.length, expected === "won" ? 1 : 0);
  return winners[0];
}

async function restart(winner, phaseName, id, state) {
  phase = "restart";
  assert.equal((await stop(winner, true)).signal, "SIGKILL");
  const replacement = await launch(winner.index);
  await step(phaseName + "Restart", { op: "status", id }, state, [replacement]);
  report.restarts[phaseName]++;
}

function metrics() {
  const nearest = (n, p) => Math.round(n[Math.ceil(n.length * p) - 1] * 1000) / 1000;
  for (const [name, values] of times) {
    values.sort((a, b) => a - b);
    report.stages[name].latencyMs = {
      median: nearest(values, 0.5),
      p95: nearest(values, 0.95),
      max: nearest(values, 1),
    };
  }
  report.elapsedMs = Math.round(performance.now() - started);
}

function inspect(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const counts = db
      .prepare(
        `SELECT count(*) AS orders, count(DISTINCT digest) AS challenges,
      count(DISTINCT message) AS messages, count(c.id) AS reservations, count(p.id) AS credits,
      count(DISTINCT p.signature) AS transactionIds,
      sum(o.asset='SOL' AND p.id IS NOT NULL) AS solCredits,
      sum(o.asset='USDC' AND p.id IS NOT NULL) AS usdcCredits
      FROM orders o LEFT JOIN consumed c USING(id) LEFT JOIN credits p USING(id)`,
      )
      .get();
    report.ledger = { ...counts };
    for (const name of ["orders", "challenges", "messages", "reservations"])
      assert.equal(counts[name], orders);
    assert.equal(counts.credits, payments);
    assert.equal(counts.transactionIds, payments);
    assert.equal(counts.solCredits, payments / 2);
    assert.equal(counts.usdcCredits, payments / 2);
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
    assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
    report.ledger.integrity = true;
  } finally {
    db.close();
  }
}

async function run() {
  dir = mkdtempSync(join(tmpdir(), "qavvi-order-contention-"));
  const path = join(dir, "orders.sqlite");
  store = openPaymentOrderStore({ path, create: true });
  await Promise.all(Array.from({ length: workers }, (_, i) => launch(i)));
  for (let i = 0; i < orders; i++) {
    phase = "fixture";
    const { id, approval, proof } = await fixture(store, i, i >= orders - payments);
    const reserve = { op: "reserve", approval };
    if (i === 0) {
      // Force the SDK's full lock timeout. All attempts must refuse to sign.
      // Release the independent lock and race normally for this same order.
      const lock = new DatabaseSync(path);
      try {
        lock.exec("BEGIN IMMEDIATE");
        await step("busyControl", reserve, "busy");
      } finally {
        lock.close();
      }
      assert.equal(store.status(id).state, "open");
    }
    const reserved = await step("reservation", reserve, "won");
    assert.equal(store.status(id).state, "pending");
    if (!proof) continue;
    const n = i - (orders - payments);
    if (n % 8 < 2) await restart(reserved, "reserved", id, "pending");
    await step("reservationReplay", reserve, "refused");
    if (n % 4 === 0)
      await step("pendingLookup", { op: "pending", proof }, "pending", [pool[reserved.index]]);
    const paid = await step("claim", { op: "claim", proof }, "won");
    assert.equal(store.status(id).signature, proof.input.signature);
    if (n % 8 === 0) await restart(paid, "paid", id, "paid");
    await step("claimReplay", { op: "replay", proof }, "refused");
    await step("reconciliation", { op: "audit", proof }, "matched", [pool[paid.index]]);
  }
  phase = "integrity";
  store.close();
  inspect(path);
  assert.equal(report.claimBarriers, payments);
  assert.equal(report.stages.reservation.winningOrders, orders);
  assert.equal(report.stages.claim.winningOrders, payments);
  deadline.signal.throwIfAborted();
}

try {
  await run();
  phase = "shutdown";
  report.ok = true;
} catch {
  report.failedAt = phase;
} finally {
  clearTimeout(timer);
  const exits = await Promise.allSettled(pool.map((worker) => stop(worker, !report.ok)));
  try {
    try {
      store?.close();
    } finally {
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
    if (report.ok)
      assert(exits.every((exit) => exit.status === "fulfilled" && exit.value.code === 0));
  } catch {
    report.ok = false;
    report.failedAt = "cleanup";
  }
  metrics();
  console.log(JSON.stringify(report));
  if (!report.ok) process.exitCode = 1;
}
