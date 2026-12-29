import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import {
  chmodSync, linkSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { PQ402_API_BASE } from "@pq402xyz/sdk";
import { dropReceipt, openRecovery } from "./mock-pqpay.mjs";
import { publicPayment } from "./proof.mjs";
import { recoverPayment } from "./recover.mjs";

const cli = fileURLToPath(new URL("./recover.mjs", import.meta.url));
const recovery = PQ402_API_BASE + "/settle/recover";
const { transactionId } = publicPayment;
const noNetwork = "globalThis.fetch = () => process.exit(42)";
const env = { ...process.env, NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(noNetwork) };
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: "utf8" });

function sandbox(t) {
  const root = mkdtempSync(join(tmpdir(), "pqpay-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "attempt");
  return {
    dir, buyer: join(dir, "prepared.private.json"), seller: join(dir, "mock-merchant.private.json"),
  };
}

function success(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function refused(result) {
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^Offline PQPay recovery failed\. [^\n]+\n$/);
}

test("the default CLI runs both phases offline and never reports a live payment", () => {
  const { drop, resume } = success(run());
  assert.deepEqual(drop, {
    transport: "offline-mock", paymentSent: false, transactionId, mockPaymentRequests: 1, responseDropped: true,
  });
  assert.deepEqual(resume, {
    transport: "offline-mock", paymentSent: false, network: "solana-edgenet-pq", transactionId,
    slot: 2148457, amountLamports: "1000000", feeLamports: 10000, receiptRecovered: true,
    receiptReissued: false, receiptVerified: true, balanceReplayVerified: true, finalityVerified: false,
    authorizesCredit: false, mockPaymentRequests: 0, additionalFulfillments: 0,
  });
});

test("separate processes recover after a lost response without another purchase or delivery", (t) => {
  const { dir, buyer, seller } = sandbox(t);
  assert.equal(success(run("drop", dir)).responseDropped, true);
  const records = [buyer, seller].map((file) => readFileSync(file));
  assert.equal(lstatSync(dir).mode & 0o777, 0o700);
  for (const file of [buyer, seller]) assert.equal(lstatSync(file).mode & 0o777, 0o600);
  const request = JSON.parse(records[0]);
  assert.equal(request.transactionId, transactionId);
  assert.equal(request.paymentPayload.accepted.amount, publicPayment.amountLamports);
  assert.doesNotMatch(records[0].toString(), /"receipt"|"secretKey"|"privateKey"|"token"/);
  assert.equal(JSON.parse(records[1]).mockFulfillments, 1);
  refused(run("drop", dir));
  for (let i = 0; i < 2; i++) assert.equal(success(run("resume", dir)).receiptVerified, true);
  assert.deepEqual(readdirSync(dir).sort(), ["mock-merchant.private.json", "prepared.private.json"]);
  assert.deepEqual([buyer, seller].map((file) => readFileSync(file)), records);
});

test("two racing first processes can reserve only one attempt", async (t) => {
  const { dir, seller } = sandbox(t);
  const start = () => promisify(execFile)(process.execPath, [cli, "drop", dir], { env });
  const results = await Promise.allSettled([start(), start()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(results.find((r) => r.status === "rejected").reason.code, 1);
  assert.equal(JSON.parse(readFileSync(seller)).mockFulfillments, 1);
  assert.equal(success(run("resume", dir)).receiptRecovered, true);
});

test("recovery refuses changed request bytes, identity, terms or state before lookup", async (t) => {
  const { dir, buyer } = sandbox(t);
  await dropReceipt(dir);
  const original = readFileSync(buyer, "utf8");
  for (const change of [
    (r) => r.format += "1",
    (r) => r.genesis = "other",
    (r) => r.transactionId = "0".repeat(64),
    (_, p) => p.resource.url += "/new",
    (_, p) => p.payload.payer = publicPayment.payTo,
    (_, p) => p.payload.transaction += "=",
    (_, p) => p.accepted.amount = "999999",
    (_, p) => p.accepted.amount = "1000001",
    (_, p) => p.accepted.network = "solana-mainnet-bridge",
    (_, p) => p.accepted.asset = "USDC",
    (_, p) => p.accepted.payTo = publicPayment.payer,
    (_, p) => p.accepted.extra.receiptPublicKey = "another-key",
    (_, p) => p.accepted.extra.splits = [],
    (r) => r.api = "https://example.invalid/",
  ]) {
    const request = JSON.parse(original);
    change(request, request.paymentPayload);
    writeFileSync(buyer, JSON.stringify(request));
    assert.throws(() => openRecovery(dir));
  }
  for (const bad of [
    "", "{", original.replace('{"format"', '{"format":"other","format"'), Buffer.alloc(32769, 32),
  ]) {
    writeFileSync(buyer, bad);
    assert.throws(() => openRecovery(dir));
  }
});

test("insecure permissions, linked state and missing mock settlement fail closed", async (t) => {
  const { dir, buyer, seller } = sandbox(t);
  await dropReceipt(dir);
  const link = dir + "-link";
  symlinkSync(dir, link);
  assert.throws(() => openRecovery(link + "/"));
  chmodSync(dir, 0o750);
  assert.throws(() => openRecovery(dir));
  chmodSync(dir, 0o700);
  chmodSync(buyer, 0o644);
  assert.throws(() => openRecovery(dir));
  chmodSync(buyer, 0o600);
  linkSync(buyer, buyer + ".copy");
  assert.throws(() => openRecovery(dir));
  unlinkSync(buyer + ".copy");
  unlinkSync(seller);
  await assert.rejects(recoverPayment(openRecovery(dir)));
  await assert.rejects(dropReceipt(dir));
  symlinkSync(buyer, seller);
  await assert.rejects(recoverPayment(openRecovery(dir)));
  unlinkSync(buyer);
  symlinkSync(seller, buyer);
  assert.throws(() => openRecovery(dir));
});

test("no live switch, provider details or private state are echoed on failure", async (t) => {
  const { dir, seller } = sandbox(t);
  refused(run("--live"));
  refused(run("resume", dir));
  await dropReceipt(dir);
  const event = JSON.parse(readFileSync(seller));
  event.receipt.signature = "private-response-sentinel";
  writeFileSync(seller, JSON.stringify(event));
  const result = run("resume", dir);
  refused(result);
  assert.ok(!result.stderr.includes("private-response-sentinel"));
});

// Exercise the actual recovery request before replacing any mock response.
function intercept(dir, change = () => {}, recoveryReply) {
  const { payment, readOnly } = openRecovery(dir);
  const calls = [];
  return {
    calls, payment,
    readOnly: async (url, init) => {
      const method = JSON.parse(init.body).method ?? url;
      calls.push(method);
      const response = await readOnly(url, init);
      const body = await response.json();
      change(body, method, calls.length);
      return method === recovery && recoveryReply ? recoveryReply(body) : Response.json(body);
    },
  };
}

test("one SDK recovery request and three pinned RPC reads have no paid route", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network access"));
  const { dir } = sandbox(t);
  await dropReceipt(dir);
  const capture = intercept(dir, (body, method) => {
    if (method === recovery) body.reissued = true;
  });
  const report = await recoverPayment(capture);
  assert.equal(report.receiptReissued, true);
  assert.equal(report.additionalFulfillments, 0);
  assert.deepEqual(capture.calls, [recovery, "getGenesisHash", "getTransaction", "getGenesisHash"]);
  await assert.rejects(recoverPayment({ payment: capture.payment }));
  assert.equal(network.mock.callCount(), 0);
});

test("a valid receipt cannot override a failed or ambiguous recovery response", async (t) => {
  const { dir } = sandbox(t);
  await dropReceipt(dir);
  for (const reply of [
    (body) => Response.json(body, { status: 500 }),
    (body) => Response.json({ ...body, errorReason: "settlement_unknown" }, { status: 500 }),
    (body) => Response.json(body, { status: 202 }),
    (body) => new Response(JSON.stringify(body)),
    (body) => new Response('{"recovered":false,' + JSON.stringify(body).slice(1), {
      headers: { "content-type": "application/json" },
    }),
    (body) => new Response(JSON.stringify(body).padEnd(65537), {
      headers: { "content-type": "application/json" },
    }),
  ]) {
    const capture = intercept(dir, undefined, reply);
    await assert.rejects(recoverPayment(capture));
    assert.deepEqual(capture.calls, [recovery]);
  }
});

test("unknown settlement, missing or mismatched receipts stop before any RPC read", async (t) => {
  const { dir } = sandbox(t);
  await dropReceipt(dir);
  for (const change of [
    (b) => Object.assign(b, { recovered: false, errorReason: "settlement_unknown" }),
    (b) => b.errorReason = "settlement_unknown",
    (b) => b.errorMessage = "still pending",
    (b) => b.success = true,
    (b) => delete b.recovered,
    (b) => b.recovered = "true",
    (b) => delete b.reissued,
    (b) => b.reissued = "false",
    (b) => delete b.transaction,
    (b) => b.transaction = "0".repeat(64),
    (b) => delete b.network,
    (b) => b.network = "solana-mainnet-bridge",
    (b) => delete b.receipt,
    (b) => b.receipt.signature = "altered",
    (b) => b.receipt.publicKey = "another-key",
    (b) => b.receipt.fields.transaction = "0".repeat(64),
    (b) => b.receipt.fields.payer = publicPayment.payTo,
    (b) => b.receipt.fields.amount = "999999",
    (b) => b.receipt.fields.resource += "/other",
  ]) {
    const capture = intercept(dir, change);
    await assert.rejects(recoverPayment(capture));
    assert.deepEqual(capture.calls, [recovery]);
  }
});

test("a valid receipt cannot excuse a reset, missing transaction or incorrect replay", async (t) => {
  const { dir } = sandbox(t);
  await dropReceipt(dir);
  for (const [at, change] of [
    [2, (b) => b.result = "other-genesis"],
    [3, (b) => b.result = null],
    [3, (b) => b.result.transaction[0] += "A"],
    [3, (b) => { b.result.meta.postBalances[0]++; b.result.meta.postBalances[1]--; }],
    [4, (b) => b.result = "changed-after-read"],
  ]) {
    const capture = intercept(dir, (body, _, index) => { if (index === at) change(body); });
    await assert.rejects(recoverPayment(capture));
    assert.equal(capture.calls.filter((call) => call === recovery).length, 1);
    assert.equal(capture.calls.filter((call) => call === "getTransaction").length, at === 2 ? 0 : 1);
  }
});
