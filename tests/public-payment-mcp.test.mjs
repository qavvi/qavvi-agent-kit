import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync,
  truncateSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { replayPublicPaymentRecord } from "../src/capsules/public-record.js";
import { createServer } from "../src/mcp.mjs";

const example = resolve("examples/solana/public-payment");
const record = readFileSync(join(example, "record.json"));
const signature = "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF";
const recordSha256 = "ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c";
const order = {
  sender: "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
  recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
  lamports: "47729801",
};
const pins = { signature, recordSha256 };
const other = JSON.parse(record).block.signatures[0];
const name = "replay_public_payment";
const invalidConfig = "Invalid public payment inbox or pins.";
const failed = "Could not replay the pinned public payment record.";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const call = (client, args = { signature }) => client.callTool({ name, arguments: args });

function inbox(t) {
  const root = mkdtempSync(join(tmpdir(), "qavvi-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "inbox");
  const manifest = join(dir, "pins.json");
  const file = join(dir, recordSha256 + ".json");
  cpSync(join(example, "record.json"), file);
  writeFileSync(manifest, JSON.stringify([pins]));
  return { dir, manifest, file };
}

async function connect(t, publicPaymentInbox) {
  const server = createServer({}, { publicPaymentInbox });
  const client = new Client({ name: "archive-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(a);
  await client.connect(b);
  return client;
}

async function reject(client, args) {
  const result = await call(client, args);
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: failed }]);
}

test("agents can replay an approved mainnet archive offline without receiving addresses or raw balances", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const { dir } = inbox(t);
  const client = await connect(t, dir);
  const tool = (await client.listTools()).tools.find((entry) => entry.name === name);
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.deepEqual(tool.inputSchema.required, ["signature"]);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["signature"]);
  assert.equal(tool.inputSchema.additionalProperties, false);
  const reply = await call(client);
  assert.ok(!reply.isError);
  assert.equal(reply.content.length, 1);
  const text = reply.content[0].text;
  assert.ok(Buffer.byteLength(text) < 1024);
  assert.deepEqual(JSON.parse(text), {
    scope: "archived-public-transfer",
    network: "mainnet-beta",
    recordSha256,
    digestChecked: true,
    messageSha256: "92d1671991b28d941a640878d7baa0d6ca1e8d8f79ae17946aa3019b7c5134bf",
    walletSignature: "Ed25519",
    payerSignatureVerified: true,
    slot: 485853042,
    transactionIndex: 7,
    statusContextSlot: 486907661,
    lamports: "47729801",
    feeLamports: 5000,
    reportedBalancesMatch: true,
    reportedStatus: "finalized",
    finalitySource: "archived-solana-rpc",
    consensusVerified: false,
    hardwareVerified: false,
    preSigningReviewVerified: false,
    authorizesSigning: false,
    authorizesCredit: false,
  });
  await reject(client, { signature: other });
  for (const args of [
    {}, { signature: "../private-file" }, { signature, recordSha256 },
    { signature, path: "private-file" }, { signature, url: "private-url" },
    { signature, record: { raw: "private-text" } }, { signature, approved: true },
    { signature, "private-field": true }, { signature, expectedSolTransfer: order }, { signature, ...order },
  ]) {
    const result = await call(client, args);
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result), /private-/);
  }
  assert.equal(network.mock.callCount(), 0);
});

test("pins survive aligned slot edits and a changed manifest until restart", async (t) => {
  const { dir, file, manifest } = inbox(t);
  const client = await connect(t, dir);
  const changed = Buffer.from(record.toString().replaceAll("485853042", "485853043"));
  const unpinned = replayPublicPaymentRecord({ expectedSignature: signature, record: changed });
  assert.equal(unpinned.slot, 485853043);
  assert.equal(unpinned.digestChecked, false);
  for (const bytes of [changed, Buffer.concat([record, Buffer.from("\n")])]) {
    writeFileSync(file, bytes);
    await reject(client);
  }
  const reference = readFileSync(join(example, "reference.json"));
  const hash = digest(reference);
  writeFileSync(join(dir, hash + ".json"), reference);
  writeFileSync(manifest, JSON.stringify([{ signature, recordSha256: hash }]));
  await reject(client);
  const restarted = await connect(t, dir);
  const summary = JSON.parse((await call(restarted)).content[0].text);
  assert.equal(summary.recordSha256, hash);
  assert.equal(summary.statusContextSlot, 486908952);
  writeFileSync(file, record);
  assert.equal(JSON.parse((await call(client)).content[0].text).recordSha256, recordSha256);
});

test("a matching digest cannot excuse the wrong payer signature or inconsistent evidence", async (t) => {
  const { dir, manifest } = inbox(t);
  const bad = JSON.parse(record);
  bad.status.value[0].slot++;
  const bytes = JSON.stringify(bad);
  const hash = digest(bytes);
  writeFileSync(join(dir, hash + ".json"), bytes);
  writeFileSync(manifest, JSON.stringify([
    { signature, recordSha256: hash }, { signature: other, recordSha256 },
  ]));
  const client = await connect(t, dir);
  await reject(client);
  await reject(client, { signature: other });
});

test("operator configuration rejects ambiguous, missing and malformed pins without logging paths", (t) => {
  const { dir, manifest, file } = inbox(t);
  const invalid = (publicPaymentInbox) => assert.throws(
    () => createServer({}, { publicPaymentInbox }), { message: invalidConfig },
  );
  for (const path of ["", "relative", file, join(dir, "missing")]) invalid(path);
  const text = JSON.stringify([pins]);
  for (const bad of [
    "[]", "{}", "[null]", JSON.stringify([pins, pins]),
    JSON.stringify([{ ...pins, path: "private-file" }]),
    JSON.stringify([{ signature }]), JSON.stringify([{ recordSha256 }]),
    text.replace(signature, "1".repeat(64)),
    text.replace(recordSha256, recordSha256.toUpperCase()),
    text.replace('"signature"', '"signature":"hidden","signature"'),
    Buffer.from([0xff]), " ".repeat(65537 - text.length) + text,
  ]) {
    writeFileSync(manifest, bad);
    invalid(dir);
  }
  unlinkSync(manifest);
  invalid(dir);
  writeFileSync(file, text);
  symlinkSync(file, manifest);
  invalid(dir);
  const run = spawnSync(process.execPath, ["bin/qavvi.mjs", "mcp"], {
    env: { QAVVI_PUBLIC_PAYMENT_INBOX: dir }, encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr.trim(), invalidConfig);
});

test("a missing, oversized, symlinked or replaced archive cannot reuse a previous success", async (t) => {
  const { dir, file } = inbox(t);
  const client = await connect(t, dir);
  assert.ok(!(await call(client)).isError);
  truncateSync(file, 5 * 1024 * 1024 + 1);
  await reject(client);
  unlinkSync(file);
  await reject(client);
  symlinkSync(join(example, "record.json"), file);
  await reject(client);
  unlinkSync(file);
  writeFileSync(file, record);
  renameSync(dir, dir + "-old");
  symlinkSync(dir + "-old", dir, "dir");
  await reject(client);
  assert.throws(() => createServer({}, { publicPaymentInbox: dir + "/" }), {
    message: invalidConfig,
  });
  unlinkSync(dir);
  cpSync(dir + "-old", dir, { recursive: true });
  await reject(client);
});

test("stdio only exposes the payment replay tool with a configured inbox", async (t) => {
  const { dir } = inbox(t);
  for (const enabled of [false, true]) {
    const client = new Client({ name: "payment-stdio", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("bin/qavvi.mjs"), "mcp"],
      env: enabled ? { QAVVI_PUBLIC_PAYMENT_INBOX: dir } : {},
    });
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.equal(tools.some((tool) => tool.name === name), enabled);
      if (enabled) assert.equal(JSON.parse((await call(client)).content[0].text).recordSha256, recordSha256);
    } finally {
      await client.close();
    }
  }
});

test("a second operator pin requires agreement on every call without exposing either raw record", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const { dir, file, manifest } = inbox(t);
  const reference = readFileSync(join(example, "reference.json"));
  const referenceSha256 = digest(reference);
  const second = join(dir, referenceSha256 + ".json");
  const single = await connect(t, dir);
  const original = JSON.parse((await call(single)).content[0].text);
  writeFileSync(manifest, JSON.stringify([{ ...pins, referenceSha256 }]));
  const client = await connect(t, dir);
  await reject(client);
  writeFileSync(second, reference);
  const result = await call(client);
  assert.ok(!result.isError);
  assert.deepEqual(JSON.parse(result.content[0].text), {
    ...original, referenceChecked: true, referenceSha256,
    referenceDigestChecked: true, referenceIdenticalBytes: false,
    referenceStatusContextSlot: 486908952, independentSourcesVerified: false,
  });
  assert.equal((await call(client, { signature, referenceSha256: recordSha256 })).isError, true);
  writeFileSync(manifest, JSON.stringify([pins]));
  writeFileSync(second, record);
  await reject(client);
  assert.deepEqual(JSON.parse((await call(single)).content[0].text), original);
  writeFileSync(second, reference);
  writeFileSync(file, reference);
  await reject(client);
  writeFileSync(file, record);
  unlinkSync(second);
  symlinkSync(join(example, "reference.json"), second);
  await reject(client);
  assert.equal(network.mock.callCount(), 0);
});

test("correctly pinned conflicting observations fail replay and identical copies are disclosed", async (t) => {
  const { dir, manifest } = inbox(t);
  const shifted = Buffer.from(record.toString().replaceAll("485853042", "485853043"));
  const referenceSha256 = digest(shifted);
  writeFileSync(join(dir, referenceSha256 + ".json"), shifted);
  writeFileSync(manifest, JSON.stringify([{ ...pins, referenceSha256 }]));
  await reject(await connect(t, dir));
  writeFileSync(manifest, JSON.stringify([{ ...pins, referenceSha256: recordSha256 }]));
  const result = JSON.parse((await call(await connect(t, dir))).content[0].text);
  assert.equal(result.referenceIdenticalBytes, true);
  assert.equal(result.independentSourcesVerified, false);
  for (const value of [null, "", "bad", referenceSha256.toUpperCase()]) {
    writeFileSync(manifest, JSON.stringify([{ ...pins, referenceSha256: value }]));
    assert.throws(() => createServer({}, { publicPaymentInbox: dir }), { message: invalidConfig });
  }
});

test("single and paired payment replays require the operator's exact SOL order when pinned", async (t) => {
  const { dir, manifest } = inbox(t);
  const reference = readFileSync(join(example, "reference.json"));
  const referenceSha256 = digest(reference);
  writeFileSync(join(dir, referenceSha256 + ".json"), reference);
  for (const entry of [pins, { ...pins, referenceSha256 }]) {
    const configure = (expectedSolTransfer) => {
      writeFileSync(manifest, JSON.stringify([{ ...entry, expectedSolTransfer }]));
      return connect(t, dir);
    };
    const original = JSON.parse((await call(await configure())).content[0].text);
    const client = await configure(order);
    const mismatch = await configure({ ...order, lamports: "47729802" });
    await reject(mismatch);
    await reject(await configure({ ...order, sender: order.recipient, recipient: order.sender }));
    assert.deepEqual(JSON.parse((await call(client)).content[0].text), {
      ...original, solTransferMatched: true,
    });
    assert.equal((await call(mismatch, { signature, expectedSolTransfer: order })).isError, true);
    if (entry.referenceSha256) {
      writeFileSync(join(dir, referenceSha256 + ".json"), record);
      await reject(client);
    }
  }
});

test("payment inbox rejects malformed SOL order pins at startup", (t) => {
  const { dir, manifest } = inbox(t);
  for (const expectedSolTransfer of [
    null, false, "", [], {}, { ...order, sender: "private-wallet" },
    { ...order, recipient: order.sender }, { ...order, fee: "5000" },
    { ...order, lamports: 47729801 }, { ...order, lamports: "0" },
    { ...order, lamports: "047729801" }, { ...order, lamports: "18446744073709551616" },
  ]) {
    writeFileSync(manifest, JSON.stringify([{ ...pins, expectedSolTransfer }]));
    assert.throws(() => createServer({}, { publicPaymentInbox: dir }), { message: invalidConfig });
  }
});

test("invoice windows use the reported transfer slot, never a later RPC read height", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const { dir, manifest } = inbox(t);
  const reference = readFileSync(join(example, "reference.json"));
  const referenceSha256 = digest(reference);
  writeFileSync(join(dir, referenceSha256 + ".json"), reference);
  const slot = 485853042;
  for (const entry of [pins, { ...pins, referenceSha256 }]) {
    const configure = (paymentSlotWindow, expectedSolTransfer = order) => {
      writeFileSync(manifest, JSON.stringify([{ ...entry, expectedSolTransfer, paymentSlotWindow }]));
      return connect(t, dir);
    };
    const original = JSON.parse((await call(await configure())).content[0].text);
    assert.equal(original.slot, slot);
    assert.equal(original.statusContextSlot, 486907661);
    assert.equal(original.solTransferMatched, true);
    assert.equal(original.consensusVerified, false);
    assert.equal(original.authorizesCredit, false);
    assert.ok(!Object.hasOwn(original, "reportedSlotInWindow"));
    for (const paymentSlotWindow of [
      { firstSlot: slot, lastSlot: slot },
      { firstSlot: slot - 1, lastSlot: slot },
      { firstSlot: slot, lastSlot: slot + 1 },
      { firstSlot: 1, lastSlot: Number.MAX_SAFE_INTEGER },
    ]) {
      const reply = await call(await configure(paymentSlotWindow));
      assert.deepEqual(JSON.parse(reply.content[0].text), {
        ...original, reportedSlotInWindow: true,
      });
    }
    // Both status queries were made during this window. The transfer was earlier.
    const early = await configure({ firstSlot: slot + 1, lastSlot: 486908952 });
    await reject(early);
    await reject(await configure({ firstSlot: slot - 4, lastSlot: slot - 1 }));
    const exact = { firstSlot: slot, lastSlot: slot };
    await reject(await configure(exact, { ...order, lamports: "47729800" }));
    await configure(exact);
    await reject(early);
    for (const override of [{ paymentSlotWindow: exact }, { reportedSlotInWindow: true }]) {
      const reply = await call(early, { signature, ...override });
      assert.equal(reply.isError, true);
      assert.doesNotMatch(JSON.stringify(reply), /485853042|486908952/);
    }
  }
  assert.equal(network.mock.callCount(), 0);
});

test("a window never excuses disagreement between independently pinned records", async (t) => {
  const { dir, manifest } = inbox(t);
  const shifted = Buffer.from(record.toString().replaceAll("485853042", "485853043"));
  const referenceSha256 = digest(shifted);
  writeFileSync(join(dir, referenceSha256 + ".json"), shifted);
  const configure = (entry) => {
    writeFileSync(manifest, JSON.stringify([{
      ...entry, expectedSolTransfer: order,
      paymentSlotWindow: { firstSlot: 485853042, lastSlot: 485853043 },
    }]));
    return connect(t, dir);
  };
  for (const recordSha256 of [pins.recordSha256, referenceSha256]) {
    const reply = await call(await configure({ signature, recordSha256 }));
    assert.equal(JSON.parse(reply.content[0].text).reportedSlotInWindow, true);
  }
  await reject(await configure({ ...pins, referenceSha256 }));
});

test("invoice windows require an exact order and two inclusive positive safe integers", (t) => {
  const { dir, manifest } = inbox(t);
  const valid = { firstSlot: 1, lastSlot: 485853042 };
  const invalid = (entries) => {
    writeFileSync(manifest, JSON.stringify(entries));
    assert.throws(() => createServer({}, { publicPaymentInbox: dir }), { message: invalidConfig });
  };
  const entry = { ...pins, expectedSolTransfer: order, paymentSlotWindow: valid };
  writeFileSync(manifest, JSON.stringify([entry]));
  assert.doesNotThrow(() => createServer({}, { publicPaymentInbox: dir }));
  invalid([{ ...pins, paymentSlotWindow: valid }]);
  invalid([entry, { ...pins, signature: other, paymentSlotWindow: valid }]);
  for (const paymentSlotWindow of [
    null, {}, [], false, { ...valid, now: 1 }, { firstSlot: 2, lastSlot: 1 },
    ...["firstSlot", "lastSlot"].flatMap((key) =>
      [undefined, null, 0, -1, true, "1", 1.5, Number.MAX_SAFE_INTEGER + 1]
        .map((value) => ({ ...valid, [key]: value }))),
  ]) invalid([{ ...entry, paymentSlotWindow }]);
});
