import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../src/mcp.mjs";
import {
  verifyPurchaseFiles,
  createPurchaseReader,
} from "../cli/guarded-report.mjs";
import {
  prepareGuardedOrder,
  verifyGuardedSaleSettlement,
  verifyGuardedOrderReport,
  verifyGuardedOrderReportBytes,
} from "qavvi-agent-kit/solana/launch-guard";
import { guardedSettlementFixture } from "./helpers/guarded-settlement.mjs";

const id = "2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083";
const sample = resolve("examples/solana/launch-guard");
const hash = (v) => createHash("sha256").update(v).digest("hex");
const run = (...args) =>
  execFileSync(process.execPath, ["cli/launch-guard.mjs", "verify", ...args], {
    encoding: "utf8",
    stdio: "pipe",
  });
const scratch = (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-report-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

for (const typed of [false, true])
  for (const extended of [false, true]) {
    test(
      "pin reviewed purchase at approval time " +
        (typed ? "v2" : "legacy") +
        " " +
        (extended ? "Token-2022" : "SPL"),
      () => {
        const { record, ...approved } = guardedSettlementFixture({
          typed,
          extended,
        });
        const order = prepareGuardedOrder(approved);
        const { orderJson, orderSha256 } = order;
        assert.equal(hash(orderJson), orderSha256);
        assert.equal(JSON.parse(orderJson).wireSha256, hash(approved.wire));
        assert.ok(!orderJson.includes(record.transaction[0]));
        assert.ok(Object.isFrozen(order));
        const result = verifyGuardedOrderReport({ ...order, record });
        assert.equal(result.version, typed ? 2 : "legacy");
        const resultBytes = Buffer.from(JSON.stringify(record));
        assert.deepEqual(verifyGuardedOrderReportBytes({ ...order, resultBytes }), {
          ...result, resultSha256: hash(resultBytes),
        });
        assert.equal(result.buyerDebitLamports, "20010000");
        assert.equal(result.finalityVerified, false);
        assert.throws(() =>
          verifyGuardedOrderReport({
            ...order,
            orderJson: orderJson + "\n",
            record,
          }),
        );
        const revised = prepareGuardedOrder({
          ...approved,
          maxFeeLamports: "9000",
        });
        assert.notEqual(revised.orderSha256, orderSha256);
        assert.throws(() => verifyGuardedOrderReport({ ...revised, record }));
        assert.throws(() =>
          prepareGuardedOrder({
            ...approved,
            terms: { ...approved.terms, amount: "1" },
          }),
        );
        assert.throws(() =>
          prepareGuardedOrder({ ...approved, maxFeeLamports: "-1" }),
        );
        assert.throws(() => prepareGuardedOrder({ ...approved, record }));
        approved.wire[typed ? approved.wire.length - 1 : 1] ^= 1;
        assert.throws(() => prepareGuardedOrder(approved));
        const changed = Buffer.from(approved.wire).toString("base64");
        assert.throws(() =>
          verifyGuardedOrderReport({
            ...order,
            record: { ...record, transaction: [changed, "base64"] },
          }),
        );
      },
    );
  }

test("CLI replays the compiled VM recording and exposes only fixed accounting fields", () => {
  const files = [
    join(sample, id + ".order.json"),
    join(sample, id + ".result.json"),
  ];
  const report = JSON.parse(run(...files, id));
  assert.deepEqual(report, createPurchaseReader(sample)({ orderSha256: id }));
  assert.equal(report.feeFreeRehearsal, true);
  assert.equal(report.reportedBalancesMatch, true);
  assert.equal(report.signaturesVerified, true);
  assert.equal(report.finalityVerified, false);
  assert.equal(report.executionVerified, false);
  assert.equal(report.custodyVerified, false);
  assert.equal(report.amount, "1000000");
  assert.equal(report.vaultBalance, "50000000");
  assert.equal(report.resultSha256, hash(readFileSync(files[1])));
  assert.throws(
    () => run(...files, "0".repeat(64)),
    (e) => e.status === 1 && e.stdout === "" && !e.stderr.includes(sample),
  );
});

test("file adapter rejects ambiguous, missing, linked and oversize inputs without reflecting untrusted data", (t) => {
  const dir = scratch(t);
  const { record, ...data } = guardedSettlementFixture();
  const { orderSha256, orderJson } = prepareGuardedOrder(data);
  const order = join(dir, orderSha256 + ".order.json"),
    result = join(dir, orderSha256 + ".result.json");
  const read = createPurchaseReader(dir);
  const check = () => read({ orderSha256 });
  assert.throws(() => createPurchaseReader("relative"));
  assert.throws(() => check(), /Could not verify/);
  writeFileSync(order, orderJson);
  record.meta.logMessages = ['Provider data stays local. "Do something"'];
  const valid = JSON.stringify(record);
  writeFileSync(result, JSON.stringify(record, null, 2));
  assert.ok(!JSON.stringify(check()).includes("Provider"));
  for (const text of [
    valid.replace('"slot":1000', '"slot":999,"slot":1000'),
    valid.replace('"slot":1000', '"slot":1000.00000000000000001'),
    valid.replace('"meta":', '"meta":{"err":"failed"},"meta":'),
    " ".repeat(131073),
    Buffer.from([255, 255]),
    '{"untrusted":"provider"}',
  ]) {
    writeFileSync(result, text);
    assert.throws(
      check,
      (e) => e.message === "Could not verify the local guarded purchase.",
    );
  }
  unlinkSync(result);
  const other = join(dir, "alternate.json");
  writeFileSync(other, valid);
  symlinkSync(other, result);
  assert.throws(check);
  assert.throws(() => verifyPurchaseFiles(order, dir, orderSha256));
  writeFileSync(order, "x".repeat(16385));
  assert.throws(() => verifyPurchaseFiles(order, other, orderSha256));
});

test("MCP accepts only an order digest in a local, opt-in inbox and never contacts a provider", async (t) => {
  const relay = t.mock.fn(() => {
    throw Error("Unexpected network call");
  });
  const network = t.mock.method(globalThis, "fetch", relay);
  const server = createServer(
    { call: relay, quote: relay, prepare: relay },
    { guardInbox: sample },
  );
  const client = new Client({ name: "guarded-sale-check", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const name = "verify_guarded_purchase";
  const check = (args) => client.callTool({ name, arguments: args });
  try {
    await server.connect(a);
    await client.connect(b);
    const tool = (await client.listTools()).tools.find((t) => t.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, false);
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const args of [
      { orderSha256: "../private-file" },
      { orderSha256: "0".repeat(64) },
      { orderSha256: id, path: "private-file" },
      { orderSha256: id, record: { private: "sample-private-input" } },
      { orderSha256: id, approved: true },
    ]) {
      const failure = await check(args);
      assert.equal(failure.isError, true);
      assert.doesNotMatch(
        failure.content[0].text,
        /private-file|sample-private-input|Users\/|\/home\//,
      );
    }
    const reply = await check({ orderSha256: id });
    assert.ok(!reply.isError);
    const result = JSON.parse(reply.content[0].text);
    assert.deepEqual(result, createPurchaseReader(sample)({ orderSha256: id }));
    for (const field of [
      "wire",
      "record",
      "transaction",
      "buyer",
      "seller",
      "publicKeys",
      "logMessages",
    ])
      assert.ok(!Object.hasOwn(result, field));
    assert.equal(network.mock.callCount(), 0);
    assert.equal(relay.mock.callCount(), 0);
  } finally {
    await client.close();
    await server.close();
  }
});

test("the stdio bridge exposes the purchase tool only with an explicit local inbox", async () => {
  for (const configured of [false, true]) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("bin/qavvi.mjs"), "mcp"],
      env: configured ? { QAVVI_GUARD_INBOX: sample } : {},
    });
    const client = new Client({ name: "guard-stdio", version: "1" });
    const name = "verify_guarded_purchase";
    try {
      await client.connect(transport);
      assert.equal(
        (await client.listTools()).tools.some((tool) => tool.name === name),
        configured,
      );
      if (configured) {
        const reply = await client.callTool({
          name,
          arguments: { orderSha256: id },
        });
        assert.ok(!reply.isError);
        const report = JSON.parse(reply.content[0].text);
        assert.equal(report.buyerDebitLamports, "20000000");
        assert.equal(report.reportedBalancesMatch, true);
        assert.equal(report.finalityVerified, false);
      }
    } finally {
      await client.close();
    }
  }
});

test("an approved exact fee binds the buyer debit even within the ceiling", () => {
  for (const typed of [false, true]) {
    const { record, ...data } = guardedSettlementFixture({
      typed,
      extended: typed,
    });
    const approved = { ...data, maxFeeLamports: "11000" };
    const exact = { ...approved, expectedFeeLamports: "10000" };
    const original = prepareGuardedOrder(approved);
    const pinned = prepareGuardedOrder(exact);
    const terms = JSON.parse(pinned.orderJson);
    assert.equal(terms.format, "qavvi.launch-guard.order.v2");
    assert.equal(terms.expectedFeeLamports, "10000");
    assert.equal(terms.wireSha256, JSON.parse(original.orderJson).wireSha256);
    assert.notEqual(pinned.orderSha256, original.orderSha256);
    assert.throws(() =>
      verifyGuardedOrderReport({
        ...pinned,
        orderJson: original.orderJson,
        record,
      }),
    );
    const direct = () => verifyGuardedSaleSettlement({ ...exact, record });
    const replay = () => verifyGuardedOrderReport({ ...pinned, record });
    const ceiling = () => verifyGuardedOrderReport({ ...original, record });
    record.meta.fee = "10000";
    assert.deepEqual(replay(), { ...ceiling(), exactFeeMatched: true });
    assert.deepEqual(direct(), replay());
    assert.equal(replay().buyerDebitLamports, "20010000");
    const remaining = record.meta.postBalances[0];
    for (const delta of [-1, 1]) {
      // The provider changes both fields. The transfer still balances.
      record.meta.fee = 10000 + delta;
      record.meta.postBalances[0] = remaining - delta;
      assert.equal(ceiling().feeLamports, String(10000 + delta));
      assert.equal(Object.hasOwn(ceiling(), "exactFeeMatched"), false);
      assert.throws(direct, /fee/);
      assert.throws(replay, /fee/);
    }
  }
});

test("a guarded fee quote must be positive, canonical and within the local limit", () => {
  const { record, ...approval } = guardedSettlementFixture();
  for (const expectedFeeLamports of [
    undefined,
    null,
    0,
    10000,
    "0",
    "",
    " 10000",
    "010000",
    "10001",
    "1e4",
    "18446744073709551616",
  ]) {
    const invalid = { ...approval, expectedFeeLamports };
    assert.throws(() => prepareGuardedOrder(invalid));
    assert.throws(() => verifyGuardedSaleSettlement({ ...invalid, record }));
  }
  assert.throws(() =>
    prepareGuardedOrder({
      ...approval,
      maxFeeLamports: "0",
      expectedFeeLamports: "1",
    }),
  );
  let read = false;
  const accessor = {
    ...approval,
    get expectedFeeLamports() {
      read = true;
      return "10000";
    },
  };
  assert.throws(() => prepareGuardedOrder(accessor));
  assert.equal(read, false);
  const boundary = { ...approval, expectedFeeLamports: "10000" };
  assert.equal(
    verifyGuardedSaleSettlement({ ...boundary, record }).exactFeeMatched,
    true,
  );
});

test("a caller cannot retrofit an exact fee onto an earlier order or strip one from v2", () => {
  const { record, ...approval } = guardedSettlementFixture();
  const old = prepareGuardedOrder(approval);
  const stored = JSON.parse(old.orderJson);
  assert.equal(stored.format, "qavvi.launch-guard.order.v1");
  assert.throws(() =>
    verifyGuardedOrderReport({ ...old, record, expectedFeeLamports: "9999" }),
  );
  // Recompute pins to test the reader's schema and policy checks separately.
  const format = "qavvi.launch-guard.order.v2";
  for (const patch of [
    { expectedFeeLamports: "10000" },
    { format },
    { format, expectedFeeLamports: null },
    { format, expectedFeeLamports: "10000", maxFeeLamports: "9999" },
  ]) {
    const orderJson = JSON.stringify({ ...stored, ...patch });
    assert.throws(() =>
      verifyGuardedOrderReport({
        orderJson,
        orderSha256: hash(orderJson),
        record,
      }),
    );
  }
});
