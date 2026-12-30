import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import dcap from "@phala/dcap-qvl";
import { createServer } from "../src/mcp.mjs";

const name = "verify_public_payment_audit";
const replay = "replay_public_payment";
const signature = "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF";
const order = {
  sender: "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
  recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
  lamports: "47729801",
};
const error = "Could not verify the pinned public payment audit.";
const configError = "Invalid public audit inbox or pins.";
const json = (data) => Buffer.from(JSON.stringify(data));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const example = (key) => readFileSync(resolve("examples/solana/public-payment", key + ".json"));
const record = example("record");
const audit = example("audit");
const reference = example("reference");
const other = JSON.parse(record).block.signatures[0];

// Historical Intel data is stale. Only positive transport tests replace the
// DCAP verdict. Wallet, worker, ML-DSA and payment bindings still run.
const stale = JSON.parse(readFileSync("tests/fixtures/capsule-tdx.json")).collateral;
for (const key of ["root_ca_crl", "pck_crl", "tcb_info_signature", "qe_identity_signature"])
  stale[key] = [...Buffer.from(stale[key], "hex")];
const envelope = {
  version: "qavvi-public-payment-bundle-v1",
  record: record.toString("base64"),
  audit: audit.toString("base64"),
  collateral: json({ ...stale, pck_certificate_chain: null }).toString("base64"),
};
const bundle = json(envelope);
const call = (client, args = { signature }, tool = name) =>
  client.callTool({ name: tool, arguments: args });

function offline(t) {
  const deny = () => assert.fail("unexpected network request");
  const fetch = t.mock.method(globalThis, "fetch", deny);
  const pcs = t.mock.method(dcap, "getCollateralFromPcs", deny);
  t.after(() => {
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(pcs.mock.callCount(), 0);
  });
}

function stubVerdict(t) {
  return t.mock.method(dcap, "verify", (bytes) => ({
    status: "UpToDate", report: dcap.Quote.parse(bytes).report,
  }));
}

function inbox(t, bytes = bundle, second = reference) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (digest) => join(dir, digest + ".json");
  const pins = { signature, bundleSha256: hash(bytes) };
  const manifest = join(dir, "pins.json");
  writeFileSync(file(pins.bundleSha256), bytes);
  if (second !== null) {
    pins.referenceSha256 = hash(second);
    writeFileSync(file(pins.referenceSha256), second);
  }
  writeFileSync(manifest, json([pins]));
  return { dir, pins, manifest, file };
}

async function connect(t, dir, publicPaymentInbox) {
  const server = createServer({}, { publicAuditInbox: dir, publicPaymentInbox });
  const client = new Client({ name: "audit-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => { await client.close(); await server.close(); });
  await server.connect(a);
  await client.connect(b);
  return client;
}

async function reject(client, args) {
  const response = await call(client, args);
  assert.equal(response.isError, true);
  assert.deepEqual(response.content, [{ type: "text", text: error }]);
}

async function result(client) {
  const response = await call(client);
  assert.ok(!response.isError);
  assert.equal(response.content.length, 1);
  const text = response.content[0].text;
  assert.ok(Buffer.byteLength(text) < 1280);
  assert.doesNotMatch(text, /"sender"|"recipient"|"signature"|"collateral"|"quote"|"preBalances"|"postBalances"|"capsule"|"publicSalt"/);
  return JSON.parse(text);
}

test("audit MCP accepts only a signature and reports a post-settlement audit separately from the wallet", async (t) => {
  offline(t);
  const check = stubVerdict(t);
  const { dir, pins } = inbox(t);
  const client = await connect(t, dir);
  const { tools } = await client.listTools();
  assert.ok(!tools.some((tool) => tool.name === replay));
  const tool = tools.find((tool) => tool.name === name);
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.deepEqual(tool.inputSchema.required, ["signature"]);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["signature"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const report = await result(client);
  assert.equal(report.scope, "archived-post-settlement-audit");
  assert.equal(report.hardwareVerified, true);
  assert.equal(report.auditSignature, "ML-DSA-65");
  assert.equal(report.walletSignature, "Ed25519");
  assert.equal(report.issuedAt, 1798213894713);
  assert.equal(report.lamports, "47729801");
  assert.equal(report.slot, 485853042);
  assert.equal(report.bundleSha256, pins.bundleSha256);
  assert.equal(report.auditSha256, hash(audit));
  assert.equal(report.recordSha256, hash(record));
  assert.equal(report.referenceSha256, pins.referenceSha256);
  assert.equal(report.referenceDigestChecked, true);
  assert.equal(report.referenceChecked, true);
  assert.equal(report.referenceIdenticalBytes, false);
  assert.equal(report.finalitySource, "archived-solana-rpc");
  for (const key of ["independentSourcesVerified", "consensusVerified", "preSigningReviewVerified", "authorizesCredit", "authorizesSigning"])
    assert.equal(report[key], false);
  for (const args of [
    {}, { signature: "../private-file" }, pins, { signature, "private-field": true },
    { signature, path: "private-file" }, { signature, now: 0 },
    { signature, reference: null }, { signature, collateral: "private-response" },
    { signature, expectedSolTransfer: order }, { signature, ...order },
    { signature, workerPin: "private-pin" }, { signature, allowPublicRpc: true },
  ]) {
    const response = await call(client, args);
    assert.equal(response.isError, true);
    assert.doesNotMatch(JSON.stringify(response), /private-/);
  }
  await reject(client, { signature: other });
  assert.equal(check.mock.callCount(), 1);
});

test("an operator SOL order applies to the audited transfer with or without a reference", async (t) => {
  offline(t);
  stubVerdict(t);
  for (const second of [null, reference]) {
    const { dir, pins, manifest } = inbox(t, bundle, second);
    const original = await result(await connect(t, dir));
    assert.ok(!Object.hasOwn(original, "solTransferMatched"));
    writeFileSync(manifest, json([{ ...pins, expectedSolTransfer: order }]));
    const client = await connect(t, dir);
    assert.deepEqual(await result(client), { ...original, solTransferMatched: true });
    for (const expectedSolTransfer of [
      { ...order, lamports: "47729800" },
      { ...order, sender: order.recipient, recipient: order.sender },
    ]) {
      writeFileSync(manifest, json([{ ...pins, expectedSolTransfer }]));
      await reject(await connect(t, dir));
    }
  }
});

test("invoice windows use the audited transfer slot with or without a second record", async (t) => {
  offline(t);
  stubVerdict(t);
  for (const second of [null, reference]) {
    const { dir, pins, manifest } = inbox(t, bundle, second);
    const configure = (paymentSlotWindow, expectedSolTransfer = order) => {
      writeFileSync(manifest, json([{ ...pins, expectedSolTransfer, paymentSlotWindow }]));
      return connect(t, dir);
    };
    const original = await result(await configure());
    assert.equal(original.slot, 485853042);
    assert.ok(!Object.hasOwn(original, "reportedSlotInWindow"));
    const exact = { firstSlot: original.slot, lastSlot: original.slot };
    const accepted = await configure(exact);
    assert.deepEqual(await result(accepted), { ...original, reportedSlotInWindow: true });
    await reject(await configure({ firstSlot: original.slot + 1, lastSlot: 486908952 }));
    await reject(await configure({ firstSlot: 1, lastSlot: original.slot - 1 }));
    await reject(await configure(exact, { ...order, lamports: "47729802" }));
    assert.equal((await call(accepted, { signature, paymentSlotWindow: exact })).isError, true);
    assert.equal((await result(accepted)).authorizesCredit, false);
  }
});

test("the agent cannot drop the reference, replace its bytes or repin an active bridge", async (t) => {
  offline(t);
  const check = stubVerdict(t);
  const { dir, file, manifest, pins } = inbox(t);
  const client = await connect(t, dir);
  const second = file(pins.referenceSha256);
  const first = file(pins.bundleSha256);
  assert.equal((await result(client)).referenceChecked, true);
  writeFileSync(second, Buffer.concat([reference, Buffer.of(10)]));
  writeFileSync(manifest, json([{ signature, bundleSha256: pins.bundleSha256 }]));
  await reject(client);
  unlinkSync(second);
  await reject(client);
  symlinkSync(resolve("examples/solana/public-payment/reference.json"), second);
  await reject(client);
  const noRef = await result(await connect(t, dir));
  assert.equal(noRef.referenceChecked, false);
  assert.ok(!Object.hasOwn(noRef, "referenceSha256"));
  assert.ok(!Object.hasOwn(noRef, "referenceDigestChecked"));
  assert.ok(!Object.hasOwn(noRef, "referenceIdenticalBytes"));
  unlinkSync(second);
  writeFileSync(second, reference);
  writeFileSync(first, Buffer.concat([bundle, Buffer.of(10)]));
  await reject(client);
  truncateSync(first, 8 * 1024 * 1024 + 1);
  await reject(client);
  assert.equal(check.mock.callCount(), 2);
});

test("exactly repeated references are visible and a conflicting pinned observation fails", async (t) => {
  offline(t);
  stubVerdict(t);
  const repeated = await result(await connect(t, inbox(t, bundle, record).dir));
  assert.equal(repeated.referenceIdenticalBytes, true);
  assert.equal(repeated.independentSourcesVerified, false);
  const changed = JSON.parse(reference);
  changed.transaction.meta.preBalances[0]++;
  changed.transaction.meta.postBalances[0]++;
  await reject(await connect(t, inbox(t, bundle, json(changed)).dir));
});

test("stale or missing Intel data, a relabeled audit and a record alone never fall back to replay", async (t) => {
  offline(t);
  t.mock.method(Date, "now", () => Date.parse("2040-01-01T00:00:00Z"));
  const check = t.mock.method(dcap, "verify");
  const payments = inbox(t, record, null);
  writeFileSync(payments.manifest, json([{ signature, recordSha256: hash(record) }]));
  const altered = JSON.parse(audit);
  altered.transactionIndex++;
  for (const bytes of [bundle, json({ ...envelope, collateral: "" }),
    json({ ...envelope, audit: json(altered).toString("base64") }), record]) {
    const client = await connect(t, inbox(t, bytes).dir, payments.dir);
    await reject(client);
    const observed = JSON.parse((await call(client, { signature }, replay)).content[0].text);
    assert.equal(observed.hardwareVerified, false);
  }
  assert.equal(check.mock.callCount(), 1);
});

test("audit pin configuration fails closed before exposing stdio tools", (t) => {
  const { dir, manifest, pins } = inbox(t);
  const invalid = (publicAuditInbox) => assert.throws(
    () => createServer({}, { publicAuditInbox }), { message: configError },
  );
  for (const path of ["", "relative", manifest]) invalid(path);
  for (const entries of [
    [], [pins, pins], [{ signature, recordSha256: hash(record) }],
    [{ ...pins, bundleSha256: pins.bundleSha256.toUpperCase() }],
    [{ ...pins, referenceSha256: null }], [{ ...pins, referenceSha256: "" }],
    [{ ...pins, expectedSolTransfer: null }], [{ ...pins, expectedSolTransfer: false }],
    [{ ...pins, expectedSolTransfer: { ...order, recipient: order.sender } }],
    [{ ...pins, expectedSolTransfer: { ...order, extra: true } }],
    [{ ...pins, paymentSlotWindow: { firstSlot: 1, lastSlot: 2 } }],
    [{ ...pins, expectedSolTransfer: order, paymentSlotWindow: { firstSlot: 1 } }],
    [{ ...pins, expectedSolTransfer: order, paymentSlotWindow: { firstSlot: 2, lastSlot: 1 } }],
    [{ ...pins, now: 0 }], [{ ...pins, path: "private-file" }],
  ]) {
    writeFileSync(manifest, json(entries));
    invalid(dir);
  }
  const run = spawnSync(process.execPath, ["bin/qavvi.mjs", "mcp"], {
    env: { QAVVI_PUBLIC_AUDIT_INBOX: dir }, encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr.trim(), configError);
});

test("stdio audit replay is opt-in and rejects expired data even with a matching order", async (t) => {
  const { dir, pins, manifest } = inbox(t);
  writeFileSync(manifest, json([{ ...pins, expectedSolTransfer: order }]));
  const client = new Client({ name: "audit-stdio", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve("bin/qavvi.mjs"), "mcp"],
    env: { QAVVI_PUBLIC_AUDIT_INBOX: dir },
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.some((tool) => tool.name === name), true);
    assert.equal(tools.some((tool) => tool.name === replay), false);
    await reject(client);
  } finally {
    await client.close();
  }
});

if (process.env.QAVVI_TEST_COLLATERAL) {
  test("real cached Intel data cannot rescue an out-of-window transfer", async (t) => {
    offline(t);
    const fresh = readFileSync(process.env.QAVVI_TEST_COLLATERAL);
    const bytes = json({ ...envelope, collateral: fresh.toString("base64") });
    const { dir, pins, manifest } = inbox(t, bytes);
    const configure = (firstSlot) => {
      writeFileSync(manifest, json([{
        ...pins, expectedSolTransfer: order, paymentSlotWindow: { firstSlot, lastSlot: 486908952 },
      }]));
      return connect(t, dir);
    };
    const accepted = await configure(485853042);
    const report = await result(accepted);
    assert.ok(report.hardwareVerified && report.reportedSlotInWindow && report.referenceChecked);
    assert.equal(report.consensusVerified, false);
    await reject(await configure(485853043));
    t.mock.method(Date, "now", () => Date.parse("2040-01-01T00:00:00Z"));
    await reject(accepted);
  });

  test("real cached Intel data verifies offline and a later call rejects expiration", async (t) => {
    offline(t);
    const fresh = readFileSync(process.env.QAVVI_TEST_COLLATERAL);
    const bytes = json({ ...envelope, collateral: fresh.toString("base64") });
    const client = await connect(t, inbox(t, bytes).dir);
    assert.equal((await result(client)).hardwareVerified, true);
    t.mock.method(Date, "now", () => Date.parse("2040-01-01T00:00:00Z"));
    await reject(client);
  });
}
