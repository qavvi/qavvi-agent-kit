import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMigrationReader, migrationFromEnvironment } from "../src/migration-mcp.mjs";
import { createServer } from "../src/mcp.mjs";

const name = "verify_edgenet_migration";
const sha = (data) => createHash("sha256").update(data).digest("hex");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const report = {
  scope: "archived-edgenet-migration",
  approvalDigestChecked: true,
  recordDigestsChecked: true,
  signaturesVerified: true,
  balanceReplayVerified: true,
  fundedSenderMatched: true,
  reportedSlotsInWindow: true,
  order: "later-slot",
  finalized: false,
  executionVerified: false,
  settlementVerified: false,
  currentAuthorityVerified: false,
  fundProvenanceVerified: false,
};
const error = "Could not verify the approved Edgenet migration.";
const invalid = /Invalid Edgenet migration files or pins/;

function sample(t) {
  const dir = execFileSync(process.execPath, ["examples/solana/edgenet-migration-files.mjs"], {
    encoding: "utf8",
  }).trim();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return {
    approvalFile: join(dir, "approval.json"),
    approvalSha256: "a340a3f59c4d2613383cbc2c2441c8726c924965296b753548e674cbc81802a3",
    fundingFile: join(dir, "funding.json"),
    paymentFile: join(dir, "payment.json"),
  };
}

function env(files) {
  return {
    QAVVI_MIGRATION_APPROVAL_FILE: files.approvalFile,
    QAVVI_MIGRATION_APPROVAL_SHA256: files.approvalSha256,
    QAVVI_MIGRATION_FUNDING_FILE: files.fundingFile,
    QAVVI_MIGRATION_PAYMENT_FILE: files.paymentFile,
  };
}

const client = () => new Client({ name: "migration-test", version: "1" });
const call = (c, args = {}) => c.callTool({ name, arguments: args });
async function connect(t, options) {
  const server = createServer({}, options);
  const c = client();
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await c.close(); await server.close(); });
  await server.connect(a);
  await c.connect(b);
  return c;
}

async function success(c, order = "later-slot") {
  const reply = await call(c);
  assert.ok(!reply.isError);
  assert.equal(reply.content.length, 1);
  assert.deepEqual(JSON.parse(reply.content[0].text), { ...report, order });
}

test("offline Edgenet migration is separate from single-transaction payer policy", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("unexpected network"));
  const migration = sample(t);
  const defaults = (await (await connect(t)).listTools()).tools;
  assert.equal(defaults.length, 8);
  const { funding } = json(migration.approvalFile);
  const readiness = {
    file: migration.fundingFile, sha256: funding.sha256, expectedFeePayer: funding.plan.source,
  };
  const c = await connect(t, { migration, readiness });
  const { tools } = await c.listTools();
  assert.equal(tools.length, defaults.length + 2);
  const tool = tools.find((entry) => entry.name === name);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.deepEqual(tool.inputSchema.properties, {});
  assert.equal(tool.inputSchema.additionalProperties, false);
  await success(c);
  const legacy = await c.callTool({ name: "verify_transaction_readiness", arguments: {} });
  assert.deepEqual(JSON.parse(legacy.content[0].text).issues, ["payer-not-ml"]);
  for (const args of [{ file: migration.approvalFile }, { [funding.signature]: "secret" }]) {
    const reply = await call(c, args);
    assert.equal(reply.isError, true);
    for (const item of [...Object.keys(args), ...Object.values(args)].filter(s => s.length > 4))
      assert.ok(!JSON.stringify(reply).includes(item));
  }
  assert.equal(network.mock.callCount(), 0);
});

test("stdio opts in with all four pins and fails closed on a partial configuration", async (t) => {
  const files = sample(t);
  const args = [resolve("bin/qavvi.mjs"), "mcp"];
  const fail = spawnSync(process.execPath, args, {
    env: { QAVVI_MIGRATION_PAYMENT_FILE: files.paymentFile }, encoding: "utf8",
  });
  assert.equal(fail.status, 1);
  assert.equal(fail.stdout, "");
  assert.match(fail.stderr, invalid);
  assert.ok(!fail.stderr.includes(files.paymentFile));
  const c = client();
  t.after(() => c.close());
  await c.connect(new StdioClientTransport({ command: process.execPath, args, env: env(files) }));
  await success(c);
});

test("migration pins reject partial, computed, inherited and ambiguous settings", (t) => {
  const pins = sample(t);
  const vars = env(pins);
  assert.equal(migrationFromEnvironment({}), undefined);
  assert.deepEqual(migrationFromEnvironment(vars), pins);
  for (const [config, read] of [[pins, createMigrationReader], [vars, migrationFromEnvironment]]) {
    assert.throws(() => read(Object.create(config)), invalid);
    for (const name of Object.keys(config)) {
      const missing = { ...config };
      delete missing[name];
      assert.throws(() => read(missing), invalid);
      assert.throws(() => read({ ...config, [name]: "" }), invalid);
      const getter = t.mock.fn();
      const accessor = Object.defineProperty({ ...config }, name, { get: getter });
      assert.throws(() => read(accessor), invalid);
      assert.equal(getter.mock.callCount(), 0);
    }
  }
  for (const change of [
    { fundingFile: pins.paymentFile }, { paymentFile: pins.approvalFile },
    { fundingFile: "relative.json" }, { paymentFile: pins.paymentFile + ".bin" },
    { approvalSha256: pins.approvalSha256.toUpperCase() }, { more: true },
  ]) assert.throws(() => createMigrationReader({ ...pins, ...change }), invalid);
});

test("each call authenticates all three files and hides changed paths and contents", async (t) => {
  const pins = sample(t);
  const migration = { ...pins };
  const c = await connect(t, { migration });
  migration.approvalSha256 = "f".repeat(64);
  migration.paymentFile = pins.fundingFile;
  const fail = async () => {
    const reply = await call(c);
    assert.equal(reply.isError, true);
    assert.deepEqual(reply.content, [{ type: "text", text: error }]);
  };
  for (const file of [pins.approvalFile, pins.fundingFile, pins.paymentFile]) {
    const original = readFileSync(file);
    writeFileSync(file, "\n", { flag: "a" });
    await fail();
    writeFileSync(file, original);
    const other = file + ".copy";
    linkSync(file, other);
    await fail();
    unlinkSync(file);
    symlinkSync(other, file);
    await fail();
    unlinkSync(file);
    await fail();
    writeFileSync(file, original);
    await success(c);
  }
});

test("fresh digests do not replace independent terms, slot bounds or strict decoding", (t) => {
  const files = sample(t);
  const original = json(files.approvalFile);
  const funding = readFileSync(files.fundingFile, "utf8");
  const payment = readFileSync(files.paymentFile, "utf8");
  const read = (approval, a = funding, b = payment) => {
    writeFileSync(files.fundingFile, a);
    writeFileSync(files.paymentFile, b);
    const text = typeof approval === "string" ? approval : JSON.stringify({
      ...approval,
      funding: { ...approval.funding, sha256: sha(a) },
      native: { ...approval.native, sha256: sha(b) },
    });
    writeFileSync(files.approvalFile, text);
    return createMigrationReader({ ...files, approvalSha256: sha(text) })();
  };
  const reject = (...args) => assert.throws(() => read(...args), { message: error });
  for (const edit of [
    (v) => v.lastSlot--,
    (v) => v.funding.plan.slot++,
    (v) => { v.funding.plan.network = "mainnet-beta"; },
    (v) => { v.funding.plan.extra = true; },
    (v) => { v.native.lamports = "1"; },
    (v) => { v.native.wire += "="; },
    (v) => { v.funding.plan.message += "\n"; },
    (v) => { v.funding.plan.publicKey += " "; },
    (v) => { v.funding.signature = v.native.transactionId; },
    (v) => { v.format = "unknown"; },
  ]) {
    const changed = structuredClone(original);
    edit(changed);
    reject(changed);
  }
  const text = JSON.stringify(original);
  reject(text.replace("{", '{"lastSlo\\u0074":1,'));
  reject(text.replace("555506", "555506.0000000000001"));
  reject(text.padEnd(16385));
  const duplicate = (text) => text.replace("{", '{"slot":1,');
  reject(original, duplicate(funding));
  reject(original, funding, duplicate(payment));
  reject(original, funding.padEnd(32769));
  reject(original, funding, payment.padEnd(32769));
  const failed = JSON.parse(payment);
  failed.meta.err = "private provider diagnostic";
  reject(original, funding, JSON.stringify(failed));
  const same = JSON.parse(payment);
  same.slot = original.funding.plan.slot;
  const within = { ...original, lastSlot: same.slot };
  reject(within, funding, JSON.stringify(same));
  delete same.transactionIndex;
  assert.throws(() => read(within, funding, JSON.stringify(same)), {
    message: "Cannot establish migration order without both transaction indexes.",
  });
  same.transactionIndex = 1;
  assert.deepEqual(read(within, funding, JSON.stringify(same)), { ...report, order: "later-index" });
});
