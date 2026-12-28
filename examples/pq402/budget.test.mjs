import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { openBudget } from "./budget.mjs";

const origin = "https://merchant.example";
const payee = "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh";
const other = "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ";
const policy = {
  origins: [origin],
  payees: [payee],
  limits: {
    SOL: { perCall: "60", daily: "100" },
    USDC: { perCall: "5", daily: "10" },
  },
  maxFeeLamports: "5000",
};

function request(id, patch = {}) {
  return {
    operationId: "operation-" + id,
    binding: id.toString(16).padStart(64, "0"),
    origin,
    payee,
    asset: "SOL",
    amount: "60",
    maxFeeLamports: "5000",
    ...patch,
  };
}

function disk(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-budget-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "budget.sqlite");
}

test("policy is explicit, checked on open and snapshotted before use", (t) => {
  const open = (policy) => openBudget({ path: ":memory:", policy });
  for (const patch of [
    { origins: [] },
    { payees: [] },
    { origins: [origin, origin] },
    { payees: new Array(1) },
    { payees: ["invalid"] },
    { origins: ["http://merchant.example"] },
    { origins: [origin + "/"] },
    { origins: ["https://*.example"] },
    { origins: ["https://u@merchant.example"] },
    { limits: {} },
    { limits: { USD: policy.limits.USDC } },
    { limits: { SOL: { perCall: "3", daily: "2" } } },
    { limits: { SOL: { perCall: "3", daily: 5 } } },
    { maxFeeLamports: 5000 },
    { extra: true },
  ])
    assert.throws(() => open({ ...policy, ...patch }));
  const config = structuredClone(policy);
  delete config.limits.USDC;
  const budget = open(config);
  t.after(budget.close);
  config.origins.push("https://other.example");
  config.payees.push(other);
  config.limits.SOL.perCall = "100";
  config.maxFeeLamports = "10000";
  assert.throws(
    () => budget.reserve(request(1, { origin: config.origins[1] })),
    /Origin/,
  );
  assert.throws(() => budget.reserve(request(1, { payee: other })), /Payee/);
  assert.throws(
    () => budget.reserve(request(1, { asset: "USDC", amount: "1" })),
    /Asset/,
  );
  assert.throws(() => budget.reserve(request(1, { amount: "61" })), /Per-call/);
  assert.throws(
    () => budget.reserve(request(1, { maxFeeLamports: "5001" })),
    /Fee/,
  );
  assert.equal(budget.reserve(request(1)).remaining, "40");
});

test("rejects ambiguous terms without consuming IDs or transfer units", (t) => {
  const budget = openBudget({ path: ":memory:", policy });
  t.after(budget.close);
  for (const patch of [
    { operationId: "" },
    { operationId: "a\0b" },
    { operationId: "a".repeat(129) },
    { binding: "f".repeat(63) },
    { binding: "A".repeat(64) },
    { origin: origin + ".evil.example" },
    { origin: origin + "/pay" },
    { payee: other },
    { asset: "sol" },
    { asset: "constructor" },
    { asset: ["SOL"] },
    { amount: "61" },
    { maxFeeLamports: "5001" },
    { asset: "USDC", amount: "6" },
    { day: "2099-01-01" },
  ])
    assert.throws(() => budget.reserve(request(1, patch)));
  for (const value of [
    0,
    1n,
    "0",
    "01",
    "1.0",
    "-1",
    "1e1",
    "18446744073709551616",
  ]) {
    assert.throws(() => budget.reserve(request(1, { amount: value })), /u64/);
    assert.throws(
      () => budget.reserve(request(1, { maxFeeLamports: value })),
      /u64/,
    );
  }
  let accessed = false;
  const input = {
    ...request(1),
    get amount() {
      accessed = true;
      return "1";
    },
  };
  assert.throws(() => budget.reserve(input), /fields/);
  assert.equal(accessed, false);
  const receipt = budget.reserve(request(1));
  assert(Object.isFrozen(receipt));
  assert.equal(receipt.state, "reserved");
  assert.equal(receipt.remaining, "40");
});

test("split payments check every payee and reserve the total once", (t) => {
  const budget = openBudget({
    path: ":memory:",
    policy: { ...policy, payees: [payee, other] },
  });
  t.after(budget.close);
  const { payee: first, ...terms } = request(1);
  const payees = [first, other];
  assert.throws(() => budget.reserve(terms), /fields/);
  assert.throws(
    () => budget.reserve({ ...terms, payee: first, payees }),
    /fields/,
  );
  assert.throws(() => budget.reserve({ ...terms, payee: payees }), /Payee/);
  for (const invalid of [[], [first, first], [first, , other], first, null]) {
    assert.throws(
      () => budget.reserve({ ...terms, payees: invalid }),
      /distinct/,
    );
  }
  assert.throws(
    () => budget.reserve({ ...terms, payees: [first, "unknown"] }),
    /Payee/,
  );
  assert.throws(
    () => budget.reserve({ ...terms, payees, amount: "61" }),
    /Per-call/,
  );
  assert.equal(budget.reserve({ ...terms, payees }).remaining, "40");
  assert.throws(() => budget.reserve(request(1)), /already reserved/);
  assert.equal(
    budget.reserve(request(2, { payee: other, amount: "40" })).remaining,
    "0",
  );
});

test("exact u64 transfer caps are independent of fees and other assets", (t) => {
  const cap = {
    perCall: "18446744073709551614",
    daily: "18446744073709551615",
  };
  const budget = openBudget({
    path: ":memory:",
    policy: { ...policy, limits: { ...policy.limits, SOL: cap } },
  });
  t.after(budget.close);
  assert.equal(
    budget.reserve(request(1, { amount: cap.perCall })).remaining,
    "1",
  );
  assert.throws(() => budget.reserve(request(2, { amount: "2" })), /Daily/);
  assert.equal(budget.reserve(request(2, { amount: "1" })).remaining, "0");
  const usdc = { asset: "USDC", amount: "5" };
  assert.equal(budget.reserve(request(3, usdc)).remaining, "5");
  assert.equal(budget.reserve(request(4, usdc)).remaining, "0");
  assert.throws(() => budget.reserve(request(5, usdc)), /Daily/);
});

test("restart keeps policy, daily reservations and both global replay keys", (t) => {
  const path = disk(t);
  let now = Date.parse("2026-12-31T23:59:59.999Z");
  t.mock.method(Date, "now", () => now);
  const initial = openBudget({ path, policy, create: true });
  assert.equal(initial.reserve(request(1)).day, "2026-12-31");
  initial.close();
  assert.throws(() => initial.reserve(request(2)), /closed/);
  assert.throws(() => openBudget({ path, policy, create: true }), /EEXIST/);
  for (const patch of [
    { payees: [payee, other] },
    { origins: [origin, "https://extra.example"] },
    { limits: { SOL: { perCall: "60", daily: "101" } } },
    { maxFeeLamports: "5001" },
  ])
    assert.throws(
      () => openBudget({ path, policy: { ...policy, ...patch } }),
      /policy mismatch/,
    );
  const limits = {
    USDC: policy.limits.USDC,
    SOL: { daily: "100", perCall: "60" },
  };
  const budget = openBudget({ path, policy: { ...policy, limits } });
  t.after(budget.close);
  assert.throws(() => budget.reserve(request(2)), /Daily/);
  assert.equal(budget.reserve(request(2, { amount: "40" })).remaining, "0");
  now++;
  const usdc = { asset: "USDC", amount: "1" };
  assert.throws(
    () => budget.reserve(request(1, { ...usdc, binding: request(3).binding })),
    /already reserved/,
  );
  assert.throws(
    () => budget.reserve(request(3, { ...usdc, binding: request(1).binding })),
    /already reserved/,
  );
  const fresh = budget.reserve(request(3));
  assert.equal(fresh.day, "2027-01-01");
  assert.equal(fresh.remaining, "40");
  now--;
  assert.throws(() => budget.reserve(request(4, usdc)), /clock/);
});

test("missing, empty, unsafe or replaced files cannot start a fresh budget", (t) => {
  const path = disk(t);
  const options = { path, policy };
  assert.throws(() => openBudget(options), /ENOENT/);
  writeFileSync(path + ".empty", "", { mode: 0o600 });
  assert.throws(
    () => openBudget({ ...options, path: path + ".empty" }),
    /Invalid/,
  );
  const budget = openBudget({ ...options, create: true });
  t.after(budget.close);
  symlinkSync(path, path + ".link");
  assert.throws(
    () => openBudget({ ...options, path: path + ".link" }),
    /Unsafe/,
  );
  chmodSync(path, 0o644);
  assert.throws(() => budget.reserve(request(1)), /Unsafe/);
  chmodSync(path, 0o600);
  renameSync(path, path + ".saved");
  renameSync(path + ".empty", path);
  assert.throws(() => budget.reserve(request(1)), /replaced/);
});

test("two simultaneous writers cannot overbook the last allowance", async (t) => {
  const path = disk(t);
  openBudget({ path, policy, create: true }).close();
  const source = `
    import { parentPort, workerData } from "node:worker_threads";
    import { openBudget } from ${JSON.stringify(new URL("./budget.mjs", import.meta.url).href)};
    const budget = openBudget(workerData);
    parentPort.once("message", (input) => {
      try { parentPort.postMessage(budget.reserve(input).remaining); }
      catch (error) { parentPort.postMessage(error.message); }
      finally { budget.close(); }
    });
    parentPort.postMessage("ready");
  `;
  const workers = [1, 2].map(
    () =>
      new Worker(
        new URL("data:text/javascript," + encodeURIComponent(source)),
        { workerData: { path, policy } },
      ),
  );
  t.after(() => Promise.all(workers.map((worker) => worker.terminate())));
  await Promise.all(workers.map((worker) => once(worker, "message")));
  const results = await Promise.all(
    workers.map(async (worker, i) => {
      const answer = once(worker, "message");
      worker.postMessage(request(i + 1));
      return (await answer)[0];
    }),
  );
  assert.deepEqual(results.sort(), ["40", "Daily budget exceeded."]);
  const budget = openBudget({ path, policy });
  t.after(budget.close);
  assert.equal(budget.reserve(request(3, { amount: "40" })).remaining, "0");
});
