// Internal child. The coordinator starts and owns the DB and gives us an
// empty environment apart from the test toolchain and temporary paths.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import { Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { fixture, offline, selectFixture } from "../order-contention/fixtures.mjs";

const host = process.cwd();
if (
  !process.connected ||
  process.argv.length !== 2 ||
  !/^\/(private\/)?tmp\/qavvi-pg-[A-Za-z0-9]{6}$/.test(host)
)
  process.exit(2);
const { Pool } = createRequire(import.meta.url)("pg");
const connect = Socket.prototype.connect;
function simulate(lookup) {
  offline(lookup);
  // Retain the offline fixture's TCP ban. Only this cluster may be reached.
  Socket.prototype.connect = function (path, ...rest) {
    assert.equal(path, host + "/.s.PGSQL.5432");
    return connect.call(this, path, ...rest);
  };
}
simulate();
const source = (name) => new URL("../../src/capsules/" + name, import.meta.url);
const settlement = ["payment-settlement.js", "usdc-settlement.js"].map((f) => source(f).href);
const hook = registerHooks({
  resolve(name, context, next) {
    if (name === "./payment-trust.js" && settlement.includes(context.parentURL))
      return {
        url: new URL("../order-contention/fixtures.mjs", import.meta.url).href,
        shortCircuit: true,
      };
    return next(name, context);
  },
});

let admin, pools, stores, open;
let stage = "import";
const report = { checks: [], contenders: 3, reserved: 0, paid: 0 };
const controllers = {
  host,
  port: 5432,
  database: "postgres",
  ssl: false,
  connectionTimeoutMillis: 3000,
  statement_timeout: 5000,
  idle_in_transaction_session_timeout: 5000,
};
function start() {
  admin = new Pool({ ...controllers, user: "fixture_admin", max: 2 });
  pools = Array.from(
    { length: report.contenders },
    () => new Pool({ ...controllers, user: "fixture_app", max: 1 }),
  );
  stores = pools.map((pool) => open({ pool }));
}
async function stop() {
  const connections = [admin, ...(pools ?? [])].filter(Boolean);
  admin = pools = stores = undefined;
  await Promise.all(connections.map((p) => p.end()));
}

async function provision() {
  stage = "private cluster";
  const {
    rows: [{ local, version }],
  } = await admin.query(
    "SELECT inet_client_addr() IS NULL AND current_setting('listen_addresses')='' AS local, current_setting('server_version_num') AS version",
  );
  assert(local);
  report.postgres = Number(version);
  stage = "provision";
  const ddl = readFileSync(source("postgres-store.sql"), "utf8");
  await admin.query(ddl);
  const owner = await admin.connect();
  try {
    await assert.rejects(owner.query(ddl), { code: "42P06" });
  } finally {
    owner.release(true);
  }
  await admin.query(`CREATE ROLE fixture_app LOGIN;
    REVOKE CREATE ON SCHEMA public FROM PUBLIC;
    REVOKE TEMPORARY ON DATABASE postgres FROM PUBLIC;
    GRANT USAGE ON SCHEMA qavvi_orders TO fixture_app;
    GRANT SELECT,INSERT ON ALL TABLES IN SCHEMA qavvi_orders TO fixture_app;`);
  stage = "restricted permissions";
  for (const sql of [
    "UPDATE qavvi_orders.orders SET id=id WHERE false",
    "DELETE FROM qavvi_orders.credits WHERE false",
    "TRUNCATE qavvi_orders.credits",
    "CREATE TABLE qavvi_orders.replacement(id text)",
  ])
    await assert.rejects(pools[0].query(sql), { code: "42501" });
  assert.equal(await stores[0].status("missing"), undefined);
  report.checks.push(stage);
}

async function expectState(id, expected) {
  const snapshots = await Promise.all(stores.map((store) => store.status(id)));
  assert.equal(snapshots[0]?.state, expected);
  for (const status of snapshots) {
    assert(Object.isFrozen(status));
    assert.deepEqual(status, snapshots[0]);
  }
  return snapshots[0];
}

async function reserve(example, other) {
  stage = "reject unreserved and mismatched";
  const {
    id,
    approval,
    proof: { input },
  } = example;
  await expectState(id, "open");
  await assert.rejects(stores[0].verifyAndClaim(input), /pending/);
  assert.equal(await stores[1].consume({ ...other.approval, id }), false);
  assert.equal(await stores[2].consume({ ...approval, expiresAt: Date.now() - 1 }), false);
  stage = "reservation race";
  const won = await Promise.all(stores.map((s) => s.consume(approval)));
  assert.equal(won.filter((v) => v === true).length, 1);
  assert.equal(won.filter((v) => v === false).length, stores.length - 1);
  report.reserved++;
  await expectState(id, "pending");
  stage = "evidence mismatch";
  selectFixture(example.proof.pin);
  let reads = 0;
  simulate(() => {
    reads++;
    return null;
  });
  for (const patch of [
    { review: other.proof.input.review },
    { signature: other.proof.input.signature },
    { review: { ...input.review, message: "" } },
    { maxFeeLamports: "1" },
  ])
    await assert.rejects(stores[0].verifyAndClaim({ ...input, ...patch }));
  assert.equal(reads, 0);
  await assert.rejects(stores[0].verifyAndClaim(input), { code: "QAVVI_NOT_FINALIZED" });
  assert.equal(reads, 1);
  await expectState(id, "pending");
}

async function credit(example, asset) {
  const {
    id,
    approval,
    proof: { input, pin, record },
  } = example;
  stage = asset + " settlement mismatch";
  selectFixture(pin);
  const wrong = structuredClone(record);
  wrong.slot += 300;
  simulate(() => wrong);
  await assert.rejects(stores[0].verifyAndClaim(input));
  await expectState(id, "pending");

  // Pause a read-only reconciliation while all pools compete to credit.
  // All transactions must be closed before awaiting an external response.
  stage = asset + " claim race";
  const audit = Promise.withResolvers(),
    claims = Promise.withResolvers();
  const auditWaiting = Promise.withResolvers(),
    allWaiting = Promise.withResolvers();
  let seen = 0;
  simulate(async (signature) => {
    assert.equal(signature, input.signature);
    if (seen++ === 0) {
      auditWaiting.resolve();
      await audit.promise;
    } else {
      if (seen === stores.length + 1) allWaiting.resolve();
      await claims.promise;
    }
    return record;
  });
  const pending = stores[0].reconcile(input);
  const deadline = AbortSignal.timeout(6000);
  const timeout = new Promise((_, reject) =>
    deadline.addEventListener("abort", () => reject(Error("Claim barrier timeout")), {
      once: true,
    }),
  );
  try {
    await Promise.race([auditWaiting.promise, pending, timeout]);
    const results = Promise.allSettled(stores.map((s) => s.verifyAndClaim(input)));
    await Promise.race([allWaiting.promise, results, timeout]);
    assert.equal(seen, stores.length + 1);
    assert.equal(
      pools.every((p) => p.totalCount === p.idleCount),
      true,
    );
    await expectState(id, "pending");
    claims.resolve();
    const rows = await results;
    const wins = rows.filter((r) => r.status === "fulfilled");
    assert.equal(wins.length, 1);
    assert.equal(wins[0].value.signature, input.signature);
    assert.equal(wins[0].value.kind, asset === "SOL" ? "sol-transfer" : "spl-transfer");
    assert.equal(wins[0].value.hardwareVerified, true);
    for (const r of rows) if (r.status === "rejected") assert.match(r.reason.message, /pending/);
    report.paid++;
  } finally {
    claims.resolve();
    audit.resolve();
  }
  stage = asset + " reconcile after credit";
  const final = await expectState(id, "paid");
  assert.equal(final.signature, input.signature);
  assert.equal(final.fee, 5000);
  assert.equal(final.slot, record.slot);
  assert(Number.isSafeInteger(final.creditedAt));
  const result = await pending;
  assert.equal(result.authorizesCredit, false);
  assert.deepEqual(result.order, final);
  assert.equal(result.settlement.signature, input.signature);
  await assert.rejects(stores[1].verifyAndClaim(input), /pending/);
  assert.equal(await stores[1].consume(approval), false);
  assert.equal(seen, stores.length + 1);
  report.checks.push(stage);
}

async function lockChecks() {
  simulate();
  stage = "deadline across PostgreSQL lock wait";
  const { id, approval } = await fixture(stores[0], 8, false);
  const holder = await admin.connect();
  try {
    const block = async () => {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('qavvi_orders:' || $1::text, 0))",
        [id],
      );
    };
    await block();
    const expiresAt = Date.now() + 350;
    const result = stores[1].consume({ ...approval, expiresAt });
    for (;;) {
      const { rowCount } = await admin.query(
        "SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted",
      );
      if (rowCount > 0) break;
      assert(Date.now() < expiresAt);
      await sleep(5);
    }
    await sleep(Math.max(5, expiresAt - Date.now() + 30));
    await holder.query("ROLLBACK");
    assert.equal(await result, false);
    await expectState(id, "open");
    report.checks.push(stage);
    stage = "lock timeout rollback";
    await block();
    await assert.rejects(stores[1].consume(approval), { code: "QAVVI_LEDGER_UNAVAILABLE" });
    await holder.query("ROLLBACK");
    await expectState(id, "open");
    assert.equal(await stores[1].consume(approval), true);
    await expectState(id, "pending");
    report.checks.push(stage);
  } finally {
    holder.release(true);
  }
}

async function orderChecks() {
  stage = "duplicate message race";
  simulate();
  // Return one confirmed blockhash to competing orders so only their IDs
  // and challenges differ. Their unsigned transaction bytes must collide.
  const fetch = globalThis.fetch;
  let block;
  globalThis.fetch = async (url, init) => {
    const response = await fetch(url, init);
    if (JSON.parse(init.body).method !== "getLatestBlockhash") return response;
    const body = await response.json();
    block ??= body.result;
    return Response.json({ ...body, result: block });
  };
  let terms;
  await fixture(
    {
      create: async (input) => {
        terms = { ...input, amount: "9007199254740993" };
        const attempts = await Promise.allSettled(
          stores.map((s, i) => s.create({ ...terms, id: "same_wire_" + i })),
        );
        const winners = attempts.filter((r) => r.status === "fulfilled");
        assert.equal(winners.length, 1);
        for (const r of attempts)
          if (r.status === "rejected") assert.match(r.reason.message, /exists/);
        return winners[0].value;
      },
    },
    5,
    false,
  );
  simulate();
  stage = "duplicate ID race";
  const attempts = await Promise.allSettled(stores.map((s) => s.create(terms)));
  assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of attempts) if (r.status === "rejected") assert.match(r.reason.message, /exists/);
  report.checks.push("duplicate unsigned message", stage);
  return terms;
}

// Simulate an application losing the driver's acknowledgement after a real
// COMMIT. Read transactions still complete normally.
function interceptWrite(onCommit) {
  return open({
    pool: {
      async connect() {
        const client = await pools[0].connect();
        let wrote = false;
        return {
          async query(sql, args) {
            const result = await client.query(sql, args);
            if (result.command === "INSERT") wrote = true;
            if (result.command === "COMMIT" && wrote) await onCommit();
            return result;
          },
          release: client.release,
        };
      },
    },
  });
}
async function uncertainCommit() {
  stage = "lost commit acknowledgement";
  simulate();
  const reserved = await fixture(stores[0], 6, false);
  const claimed = await fixture(stores[0], 7, true);
  const lost = interceptWrite(() => {
    throw Error("private fixture diagnostics");
  });
  const masked = (error) =>
    error.code === "QAVVI_LEDGER_UNAVAILABLE" && !error.message.includes("private fixture");
  await assert.rejects(lost.consume(reserved.approval), masked);
  await expectState(reserved.id, "pending");
  assert.equal(await stores[1].consume(reserved.approval), false);
  assert.equal(await stores[1].consume(claimed.approval), true);
  selectFixture(claimed.proof.pin);
  simulate(() => claimed.proof.record);
  await assert.rejects(lost.verifyAndClaim(claimed.proof.input), masked);
  const status = await expectState(claimed.id, "paid");
  assert.equal(status.signature, claimed.proof.input.signature);
  await assert.rejects(stores[1].verifyAndClaim(claimed.proof.input), /pending/);
  report.checks.push(stage);
  stage = "delayed commit acknowledgement";
  simulate();
  const slow = await fixture(stores[0], 9, false);
  const expiresAt = Date.now() + 300;
  const delayed = interceptWrite(() => sleep(Math.max(1, expiresAt - Date.now() + 30)));
  assert.equal(await delayed.consume({ ...slow.approval, expiresAt }), false);
  await expectState(slow.id, "pending");
  assert.equal(await stores[2].consume(slow.approval), false);
  report.checks.push(stage);
}

async function statusTerms(terms, alternateRecipient) {
  const { id, asset } = terms;
  stage = asset + " status terms";
  const plain = await stores[0].status(id);
  assert(!Object.hasOwn(plain, "termsMatched"));
  const checked = await stores[1].status(id, terms);
  assert.deepEqual(checked, { ...plain, termsMatched: true });
  assert(Object.isFrozen(checked));
  const value = asset === "SOL" ? "lamports" : "amount";
  for (const patch of [
    { id: "another_order" },
    { [value]: String(BigInt(terms[value]) - 1n) },
    { recipient: alternateRecipient },
    { maxFeeLamports: "4999" },
    { slotWindow: { firstSlot: plain.firstSlot + 1, lastSlot: plain.lastSlot } },
  ]) {
    await assert.rejects(stores[2].status(id, { ...terms, ...patch }), /terms do not match/);
  }
}

async function expiry() {
  stage = "expired fixture";
  simulate();
  const { prepareOrder, terms } = await import(source("order-policy.js"));
  // Only fixture creation uses a historical clock. The store and PostgreSQL
  // compare the inserted deadlines against their real, present clocks.
  const clock = Date.now;
  const issued = clock() - 360000;
  const queued = [];
  const historical = {
    create: async (input) => {
      const { order, values } = await prepareOrder(terms(input));
      queued.push(values);
      return order;
    },
  };
  let unopened, late;
  try {
    Date.now = () => issued;
    unopened = await fixture(historical, 10, false);
    late = await fixture(historical, 11, true);
  } finally {
    Date.now = clock;
  }
  for (const row of queued)
    await admin.query(
      "INSERT INTO qavvi_orders.orders VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
      row,
    );
  await admin.query("INSERT INTO qavvi_orders.consumed VALUES ($1,$2,$3)", [
    late.id,
    issued + 1000,
    late.approval.expiresAt,
  ]);
  stage = "expired reservation";
  await expectState(unopened.id, "expired");
  assert.equal(await stores[0].consume({ ...unopened.approval, expiresAt: clock() + 5000 }), false);
  report.checks.push(stage);
  stage = "late payment reconciliation";
  await expectState(late.id, "reconcile");
  await assert.rejects(stores[0].verifyAndClaim(late.proof.input), /pending/);
  selectFixture(late.proof.pin);
  simulate(() => late.proof.record);
  const audited = await stores[2].reconcile(late.proof.input);
  assert.equal(audited.authorizesCredit, false);
  assert.equal(audited.order.state, "reconcile");
  await expectState(late.id, "reconcile");
  report.checks.push(stage);
}

async function batchChecks(orders) {
  stage = "read-only merchant batch audit";
  const { auditMerchantOrders } = await import("../../examples/solana/merchant/audit.mjs");
  // No other workload is active. The runtime role can only append, so any
  // committed write would change these counts. Keep row data inside the DB.
  const counts = async () =>
    (await pools[0].query(`SELECT
      (SELECT count(*) FROM qavvi_orders.orders) AS orders,
      (SELECT count(*) FROM qavvi_orders.consumed) AS reservations,
      (SELECT count(*) FROM qavvi_orders.credits) AS credits`)).rows[0];
  const before = await counts();
  const fetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async () => {
    reads++;
    throw Error("No RPC during batch audit.");
  };
  try {
    const [sol, usdc] = orders;
    assert.equal(sol.id, usdc.id);
    assert.notEqual(sol.subject, usdc.subject);
    const total = (unit) => ({
      unit,
      creditedOrders: 1,
      creditedUnits: "1000000",
      uncreditedOrders: 0,
      uncreditedUnits: "0",
      recordedFeesLamports: "5000",
    });
    assert.deepEqual(await auditMerchantOrders({ store: stores[0], orders }), {
      orders: 2,
      allCredited: true,
      authorizesCredit: false,
      totals: { SOL: total("lamports"), USDC: total("micro-USDC") },
      issues: [],
    });
    // One invalid order must suppress totals for the entire batch, even
    // when the other order was valid and the first report succeeded.
    for (const [store, batch, row, reason] of [
      [stores[1], [{ ...sol, subject: "missing-customer" }, usdc], 1, "missing"],
      [stores[2], [sol, { ...usdc, amount: "1000001" }], 2, "terms_mismatch"],
    ]) {
      assert.deepEqual(await auditMerchantOrders({ store, orders: batch }), {
        orders: 2,
        allCredited: false,
        authorizesCredit: false,
        totals: null,
        issues: [{ row, reason }],
      });
    }
  } finally {
    globalThis.fetch = fetch;
  }
  assert.equal(reads, 0);
  assert.deepEqual(await counts(), before);
  report.checks.push(stage);
}

async function run() {
  try {
    ({ openPostgresPaymentOrderStore: open } = await import(source("postgres-store.js")));
  } finally {
    hook.deregister();
  }
  start();
  await provision();
  const terms = await orderChecks();
  stage = "order setup";
  const original = [];
  const payment = (i) =>
    fixture(
      {
        create: (input) => {
          original.push(input);
          return stores[i].create(input);
        },
      },
      i,
      true,
    );
  const sol = await payment(0);
  const usdc = await payment(1);
  await statusTerms(terms, original[0].recipient);
  await reserve(sol, usdc);
  await reserve(usdc, sol);
  report.checks.push("one reservation per asset", "unmatched evidence", "missing finalization");
  await credit(sol, "SOL");

  stage = "duplicate signature";
  await assert.rejects(
    pools[0].query(
      "INSERT INTO qavvi_orders.credits SELECT $1,signature,slot,fee,credited_at FROM qavvi_orders.credits WHERE id=$2",
      [usdc.id, sol.id],
    ),
    { code: "23505" },
  );
  await expectState(usdc.id, "pending");
  report.checks.push(stage);

  stage = "settlement witness setup";
  const { witnessChecks } = await import("./witness.mjs");
  const witnesses = new Map();
  for (const asset of ["SOL", "USDC"]) {
    stage = asset + " conflicting transaction IDs before restart";
    const otherSignature = (asset === "SOL" ? usdc : sol).proof.input.signature;
    const reservation = await witnessChecks({
      asset, admin, pools, open, simulate, expectState, otherSignature,
    });
    witnesses.set(asset, { reservation, otherSignature });
    report.checks.push(stage);
  }

  stage = "PostgreSQL restart";
  const paid = await expectState(sol.id, "paid");
  const pending = await expectState(usdc.id, "pending");
  await stop();
  const ready = once(process, "message");
  process.send("restart");
  assert.equal((await ready)[0], "ready");
  start();
  assert.deepEqual(await expectState(sol.id, "paid"), paid);
  assert.deepEqual(await expectState(usdc.id, "pending"), pending);
  assert.equal(await stores[2].consume(usdc.approval), false);
  await assert.rejects(stores[0].verifyAndClaim(sol.proof.input), /pending/);
  report.checks.push(stage);
  await credit(usdc, "USDC");
  await statusTerms(original[0], original[1].recipient);
  await statusTerms(original[1], original[0].recipient);
  report.checks.push("exact status terms for open and paid orders");

  stage = "challenge and opening excluded";
  const { rows } = await pools[0].query(
    "SELECT * FROM qavvi_orders.orders JOIN qavvi_orders.consumed USING(id) JOIN qavvi_orders.credits USING(id)",
  );
  assert.equal(rows.length, 2);
  for (const { id, approval, proof } of [sol, usdc]) {
    const row = rows.find((r) => r.id === id);
    const { review } = proof.input;
    assert.equal(row.digest, createHash("sha256").update(approval.challenge).digest("hex"));
    assert(row.message.equals(Buffer.from(review.message, "base64")));
    for (const value of [approval.challenge, review.opening]) {
      assert.equal(typeof value, "string");
      assert(!JSON.stringify(rows).includes(value));
    }
  }
  report.checks.push(stage);
  // The witness orders must still be pending until this explicit check.
  for (const [asset, { reservation, otherSignature }] of witnesses) {
    stage = asset + " settlement witness";
    await witnessChecks(
      { asset, admin, pools, open, simulate, expectState, otherSignature },
      reservation,
    );
    report.checks.push(stage);
  }
  await lockChecks();
  await expiry();
  await uncertainCommit();
  stage = "authenticated merchant recovery";
  const { merchantChecks } = await import("./merchant.mjs");
  const recoveredOrders = [];
  report.merchant = await merchantChecks({
    stores,
    simulate,
    interceptWrite,
    onRecovered: (order) => recoveredOrders.push(order),
    async reopen() {
      await stop();
      start();
      return stores;
    },
  });
  report.checks.push(stage);
  await batchChecks(recoveredOrders);
}

try {
  await run();
  await stop();
  process.send({ ...report, ok: true });
} catch (error) {
  await stop().catch(() => {});
  // Do not print pg errors, wallet material or private review data.
  const location = error.stack?.match(
    /(?:check\.mjs|merchant\.mjs|witness\.mjs|postgres-store\.js):[0-9]+/,
  )?.[0];
  const code = /^[A-Z0-9_]{3,25}$/.test(error.code) ? error.code : undefined;
  process.send({ ...report, ok: false, failedAt: stage, location, code });
} finally {
  process.disconnect();
}
