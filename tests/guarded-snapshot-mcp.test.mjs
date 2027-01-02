import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  renameSync,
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
import {
  verifyPurchaseFiles,
  verifyPurchaseSnapshotFiles,
} from "../cli/guarded-report.mjs";
import { createServer } from "../src/mcp.mjs";
import { createPurchaseSnapshotReader } from "../src/guarded-snapshot-inbox.mjs";

const example = resolve("examples/solana/launch-guard");
const read = (file) => JSON.parse(readFileSync(file, "utf8"));
const [pins] = read(join(example, "pins.json"));
const { orderSha256, snapshotSha256, programSha256 } = pins;
const name = "verify_guarded_purchase_snapshot";
const balance = "verify_guarded_purchase";
const wrong = "0".repeat(64);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const failure = "Could not verify the local guarded purchase snapshot.";
const configError = "Invalid Launch Guard snapshot inbox or pins.";
const file = (dir, kind) => join(dir, orderSha256 + "." + kind + ".json");
const call = (client, args = { orderSha256 }, tool = name) =>
  client.callTool({ name: tool, arguments: args });

function inbox(t) {
  const root = mkdtempSync(join(tmpdir(), "qavvi-private-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const dir = join(root, "inbox");
  cpSync(example, dir, { recursive: true });
  return dir;
}

async function connect(t, dir, options = {}) {
  const server = createServer({}, { guardSnapshotInbox: dir, ...options });
  const client = new Client({ name: "guard-snapshot", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(a);
  await client.connect(b);
  return client;
}

async function rejected(client, args) {
  const reply = await call(client, args);
  assert.equal(reply.isError, true);
  assert.deepEqual(reply.content, [{ type: "text", text: failure }]);
}

const pinnedInbox = (directory) => ({
  directory,
  pinsSha256: hash(readFileSync(join(directory, "pins.json"))),
});
const balanceError = "Invalid Launch Guard balance inbox or pins.";
const balanceFailure = "Could not verify the local guarded purchase.";

test("both agent tools retain a pinned position of zero and refuse a changed position", async (t) => {
  const dir = inbox(t);
  const result = file(dir, "result");
  const original = read(result);
  const bytes = JSON.stringify({ ...original, transactionIndex: 0 });
  writeFileSync(result, bytes);
  writeFileSync(join(dir, "pins.json"), JSON.stringify([{ ...pins, resultSha256: hash(bytes) }]));
  const config = pinnedInbox(dir);
  const client = await connect(t, config, { guardInbox: config });
  for (const tool of [balance, name]) {
    const response = await call(client, { orderSha256 }, tool);
    const summary = JSON.parse(response.content[0].text);
    assert.equal(summary.transactionIndex, 0);
    assert.equal(summary.resultDigestChecked, true);
    assert.equal(summary.finalityVerified, false);
    assert.equal(summary.executionVerified, false);
    const override = await call(client, { orderSha256, transactionIndex: 1 }, tool);
    assert.equal(override.isError, true);
  }
  writeFileSync(result, JSON.stringify({ ...original, transactionIndex: 1 }));
  await rejected(client);
  assert.equal((await call(client, { orderSha256 }, balance)).isError, true);
});

test("pinned balance checks match CLI output without claiming a lock or execution", async (t) => {
  const dir = inbox(t);
  const client = await connect(t, dir, { guardInbox: pinnedInbox(dir) });
  const report = verifyPurchaseFiles(
    file(dir, "order"),
    file(dir, "result"),
    orderSha256,
    pins.resultSha256,
  );
  assert.equal(report.resultDigestChecked, true);
  assert.equal(report.executionVerified, false);
  assert.equal(report.finalityVerified, false);
  assert.equal(report.snapshotMatched, undefined);
  const locked = JSON.parse((await call(client)).content[0].text);
  assert.equal(locked.snapshotMatched, true);
  unlinkSync(file(dir, "snapshot"));
  await rejected(client);
  assert.deepEqual((await call(client, { orderSha256 }, balance)).content, [
    { type: "text", text: JSON.stringify(report) },
  ]);
  for (const args of [
    { orderSha256, pinsSha256: wrong },
    { orderSha256, resultSha256: pins.resultSha256 },
    { orderSha256, directory: "private-folder" },
  ]) {
    const reply = await call(client, args, balance);
    assert.equal(reply.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /private-folder/);
  }
});

test("pinned balance reports stay fixed across evidence replacement and restarts", async (t) => {
  const dir = inbox(t);
  const manifest = join(dir, "pins.json");
  const approve = (resultSha256) =>
    writeFileSync(manifest, JSON.stringify([{ orderSha256, resultSha256 }]));
  approve(pins.resultSha256);
  const guardInbox = pinnedInbox(dir);
  const client = await connect(t, undefined, { guardInbox });
  const legacy = await connect(t, undefined, { guardInbox: dir });
  assert.throws(() => createServer({}, { guardSnapshotInbox: dir }), {
    message: configError,
  });
  const reject = async (id) => {
    const reply = await call(client, { orderSha256: id }, balance);
    assert.equal(reply.isError, true);
    assert.deepEqual(reply.content, [{ type: "text", text: balanceFailure }]);
  };
  const check = async (reader) =>
    JSON.parse((await call(reader, { orderSha256 }, balance)).content[0].text);
  await reject(wrong);
  const result = file(dir, "result");
  const bytes = readFileSync(result, "utf8");
  const record = JSON.parse(bytes);
  for (const replacement of [
    bytes + "\n",
    JSON.stringify({ ...record, slot: record.slot + 1 }),
  ]) {
    writeFileSync(result, replacement);
    approve(hash(replacement));
    await reject(orderSha256);
    const unpinned = await check(legacy);
    assert.equal(unpinned.resultSha256, hash(replacement));
    assert.equal(unpinned.resultDigestChecked, undefined);
    assert.throws(() => createServer({}, { guardInbox }), {
      message: balanceError,
    });
    const refreshed = await connect(t, undefined, {
      guardInbox: pinnedInbox(dir),
    });
    assert.equal((await check(refreshed)).resultDigestChecked, true);
  }
  writeFileSync(result, bytes);
  assert.equal((await check(client)).resultSha256, pins.resultSha256);
  renameSync(dir, dir + "-old");
  cpSync(example, dir, { recursive: true });
  await reject(orderSha256);
});

test("pinned balance startup rejects ambiguous or untrusted settings and manifests", (t) => {
  const dir = inbox(t);
  const manifest = join(dir, "pins.json");
  const config = pinnedInbox(dir);
  const invalid = (guardInbox) =>
    assert.throws(() => createServer({}, { guardInbox }), {
      message: balanceError,
    });
  for (const value of [
    { directory: dir },
    { ...config, pinsSha256: undefined },
    { ...config, pinsSha256: config.pinsSha256.toUpperCase() },
    { ...config, directory: "private-folder" },
    { ...config, approved: true },
    Object.create(config),
  ]) invalid(value);
  const pair = { orderSha256, resultSha256: pins.resultSha256 };
  const valid = JSON.stringify([pair]);
  for (const content of [
    "[]",
    JSON.stringify([pins, pair]),
    JSON.stringify([{ ...pair, snapshotSha256 }]),
    JSON.stringify([{ ...pair, resultSha256: "bad" }]),
    JSON.stringify([{ ...pair, path: "private-folder" }]),
    valid.replace('"orderSha256"', '"orderSha256":"' + wrong + '","orderSha256"'),
    valid.replace("resultSha256", "result\\u0053ha256"),
    Buffer.from([0xff]),
    valid.padEnd(65537),
  ]) {
    writeFileSync(manifest, content);
    invalid(pinnedInbox(dir));
  }
  writeFileSync(manifest, readFileSync(join(example, "pins.json"), "utf8") + "\n");
  invalid(config);
  unlinkSync(manifest);
  invalid(config);
  symlinkSync(join(example, "pins.json"), manifest);
  invalid(config);
});

test("pinned balance stdio configuration never falls back to unpinned verification", async () => {
  const env = {
    QAVVI_GUARD_PINNED_INBOX: example,
    QAVVI_GUARD_PINS_SHA256: pinnedInbox(example).pinsSha256,
  };
  for (const partial of [
    { QAVVI_GUARD_PINNED_INBOX: example },
    { QAVVI_GUARD_PINS_SHA256: env.QAVVI_GUARD_PINS_SHA256 },
    { ...env, QAVVI_GUARD_PINS_SHA256: "" },
    { ...env, QAVVI_GUARD_INBOX: "" },
    { ...env, QAVVI_GUARD_INBOX: example },
  ]) {
    const run = spawnSync(process.execPath, ["bin/qavvi.mjs", "mcp"], {
      env: partial,
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr.trim(), balanceError);
  }
  const client = new Client({ name: "balance-stdio", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("bin/qavvi.mjs"), "mcp"],
    env,
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.ok(!tools.some((tool) => tool.name === name));
    const reply = await call(client, { orderSha256 }, balance);
    assert.equal(JSON.parse(reply.content[0].text).resultDigestChecked, true);
  } finally {
    await client.close();
  }
});

test("pinned snapshot approvals survive restarts even when a new clock fits the report", async (t) => {
  const dir = inbox(t);
  const config = pinnedInbox(dir);
  const current = await connect(t, config);
  const report = async (client) =>
    JSON.parse((await call(client)).content[0].text);
  const original = await report(current);
  assert.equal(original.reportedBlockTimeStatus, "unavailable");
  const snapshotFile = file(dir, "snapshot");
  const oldBytes = readFileSync(snapshotFile);
  const changed = JSON.stringify({
    ...read(snapshotFile),
    now: original.now + 1,
  });
  writeFileSync(snapshotFile, changed);
  writeFileSync(
    join(dir, "pins.json"),
    JSON.stringify([{ ...pins, snapshotSha256: hash(changed) }]),
  );
  await rejected(current);
  assert.throws(() => createServer({}, { guardSnapshotInbox: config }), {
    message: configError,
  });
  // The standard directory trusts the refreshed manifest after a restart.
  const refreshed = await report(await connect(t, dir));
  assert.equal(refreshed.resultSha256, original.resultSha256);
  assert.equal(refreshed.horizonEnd, original.horizonEnd + 1);
  const approved = await connect(t, pinnedInbox(dir));
  assert.deepEqual(await report(approved), refreshed);
  writeFileSync(snapshotFile, oldBytes);
  await rejected(approved);
  assert.deepEqual(await report(current), original);
});

test("pinned snapshot mode retains all four approvals and rejects a mismatched lock", async (t) => {
  const dir = inbox(t);
  const manifest = join(dir, "pins.json");
  for (const key of Object.keys(pins)) {
    writeFileSync(manifest, JSON.stringify([{ ...pins, [key]: undefined }]));
    assert.throws(
      () => createServer({}, { guardSnapshotInbox: pinnedInbox(dir) }),
      { message: configError },
    );
    writeFileSync(manifest, JSON.stringify([{ ...pins, [key]: wrong }]));
    await rejected(await connect(t, pinnedInbox(dir)));
  }
  const snapshotFile = file(dir, "snapshot");
  const changed = JSON.stringify({ ...read(snapshotFile), slot: 1001 });
  writeFileSync(snapshotFile, changed);
  writeFileSync(
    manifest,
    JSON.stringify([{ ...pins, snapshotSha256: hash(changed) }]),
  );
  const config = pinnedInbox(dir);
  const client = await connect(t, config, { guardInbox: config });
  await rejected(client);
  const reply = await call(client, { orderSha256 }, balance);
  assert.equal(JSON.parse(reply.content[0].text).resultDigestChecked, true);
  for (const key of ["pinsSha256", "directory", "snapshotSha256"]) {
    const error = await call(client, { orderSha256, [key]: "private-override" });
    assert.equal(error.isError, true);
    assert.doesNotMatch(JSON.stringify(error), /private-override/);
  }
});

test("pinned snapshot startup requires an exact external digest and plain configuration", (t) => {
  const directory = inbox(t);
  const config = pinnedInbox(directory);
  const invalid = (guardSnapshotInbox) =>
    assert.throws(() => createServer({}, { guardSnapshotInbox }), {
      message: configError,
    });
  let accessed = false;
  for (const value of [
    { directory },
    { ...config, pinsSha256: undefined },
    { ...config, pinsSha256: config.pinsSha256.toUpperCase() },
    { ...config, directory: "private-folder" },
    { ...config, extra: true },
    Object.create(config),
    {
      directory,
      get pinsSha256() {
        accessed = true;
        return config.pinsSha256;
      },
    },
  ]) invalid(value);
  assert.equal(accessed, false);
  const path = join(directory, "pins.json");
  writeFileSync(path, readFileSync(path, "utf8") + "\n");
  invalid(config);
  assert.doesNotThrow(() =>
    createServer({}, { guardSnapshotInbox: pinnedInbox(directory) }),
  );
  unlinkSync(path);
  symlinkSync(join(example, "pins.json"), path);
  invalid(config);
});

test("required block time stays pinned across calls without accepting agent overrides", async (t) => {
  const dir = inbox(t);
  const timed = () => ({ ...pinnedInbox(dir), requireBlockTime: true });
  const config = timed();
  const missing = await connect(t, config);
  delete config.requireBlockTime;
  await rejected(missing);
  const override = await call(missing, { orderSha256, requireBlockTime: false });
  assert.equal(override.isError, true);
  const report = file(dir, "result");
  const record = read(report);
  const { now } = read(file(dir, "snapshot"));
  for (const blockTime of [null, now + 1, String(now)]) {
    const bytes = JSON.stringify({ ...record, blockTime });
    writeFileSync(report, bytes);
    writeFileSync(join(dir, "pins.json"), JSON.stringify([{ ...pins, resultSha256: hash(bytes) }]));
    await rejected(missing);
    const strict = await connect(t, timed());
    if (blockTime !== String(now)) {
      await rejected(strict);
      continue;
    }
    const ordinary = await connect(t, pinnedInbox(dir));
    const baseline = JSON.parse((await call(ordinary)).content[0].text);
    assert.equal(baseline.reportedBlockTimeStatus, "matched");
    assert.ok(!Object.hasOwn(baseline, "blockTimeRequired"));
    assert.deepEqual(JSON.parse((await call(strict)).content[0].text), {
      ...baseline, blockTimeRequired: true,
    });
    writeFileSync(report, bytes + "\n");
    await rejected(strict);
  }
  let reads = 0;
  for (const guardSnapshotInbox of [
    { directory: dir, requireBlockTime: true },
    { ...timed(), requireBlockTime: false },
    { ...timed(), requireBlockTime: "true" },
    { ...timed(), get requireBlockTime() { reads++; return true; } },
  ]) assert.throws(() => createServer({}, { guardSnapshotInbox }), { message: configError });
  assert.equal(reads, 0);
});

test("required block time reader accepts only an explicit order digest", (t) => {
  const dir = inbox(t);
  const path = file(dir, "result");
  const bytes = JSON.stringify({ ...read(path), blockTime: read(file(dir, "snapshot")).now });
  writeFileSync(path, bytes);
  writeFileSync(join(dir, "pins.json"), JSON.stringify([{ ...pins, resultSha256: hash(bytes) }]));
  const verify = createPurchaseSnapshotReader({ ...pinnedInbox(dir), requireBlockTime: true });
  assert.equal(verify({ orderSha256 }).blockTimeRequired, true);
  let reads = 0;
  for (const request of [
    { orderSha256, requireBlockTime: false }, Object.create({ orderSha256 }),
    { get orderSha256() { reads++; return orderSha256; } },
  ]) assert.throws(() => verify(request), { message: failure });
  assert.equal(reads, 0);
});

test("required block time stdio startup never falls back to another snapshot mode", async () => {
  const flag = { QAVVI_GUARD_TIMED_SNAPSHOT_INBOX: example };
  const env = { ...flag, QAVVI_GUARD_SNAPSHOT_PINS_SHA256: pinnedInbox(example).pinsSha256 };
  const args = [resolve("bin/qavvi.mjs"), "mcp"];
  for (const partial of [
    flag,
    { ...env, QAVVI_GUARD_SNAPSHOT_INBOX: example },
    { ...env, QAVVI_GUARD_PINNED_SNAPSHOT_INBOX: example },
    { ...env, QAVVI_GUARD_TIMED_SNAPSHOT_INBOX: "" },
    { ...env, QAVVI_GUARD_SNAPSHOT_PINS_SHA256: wrong },
  ]) {
    const result = spawnSync(process.execPath, args, { env: partial, encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.trim(), configError);
  }
  const client = new Client({ name: "required-block-time", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args, env }));
    await rejected(client);
  } finally {
    await client.close();
  }
});

test("pinned snapshot stdio settings stay independent and never select the standard inbox", async (t) => {
  const dir = inbox(t);
  writeFileSync(
    join(dir, "pins.json"),
    JSON.stringify([{ orderSha256, resultSha256: pins.resultSha256 }]),
  );
  const env = {
    QAVVI_GUARD_PINNED_SNAPSHOT_INBOX: example,
    QAVVI_GUARD_SNAPSHOT_PINS_SHA256: pinnedInbox(example).pinsSha256,
  };
  const other = {
    QAVVI_GUARD_PINNED_INBOX: dir,
    QAVVI_GUARD_PINS_SHA256: pinnedInbox(dir).pinsSha256,
  };
  for (const partial of [
    { QAVVI_GUARD_PINNED_SNAPSHOT_INBOX: example },
    { QAVVI_GUARD_SNAPSHOT_PINS_SHA256: env.QAVVI_GUARD_SNAPSHOT_PINS_SHA256 },
    { ...env, QAVVI_GUARD_SNAPSHOT_PINS_SHA256: "" },
    { ...env, QAVVI_GUARD_SNAPSHOT_PINS_SHA256: other.QAVVI_GUARD_PINS_SHA256 },
    { ...env, QAVVI_GUARD_SNAPSHOT_INBOX: "" },
    { ...env, QAVVI_GUARD_SNAPSHOT_INBOX: example },
  ]) {
    const run = spawnSync(process.execPath, ["bin/qavvi.mjs", "mcp"], {
      env: { ...other, ...partial },
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr.trim(), configError);
  }
  const client = new Client({ name: "snapshot-pins-stdio", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve("bin/qavvi.mjs"), "mcp"],
    env: { ...env, ...other },
  });
  try {
    await client.connect(transport);
    for (const tool of [balance, name]) {
      const reply = await call(client, { orderSha256 }, tool);
      const report = JSON.parse(reply.content[0].text);
      assert.equal(report.resultDigestChecked, true);
      assert.equal(report.snapshotMatched, tool === name ? true : undefined);
      assert.equal(report.executionVerified, false);
    }
  } finally {
    await client.close();
  }
});

test("snapshot MCP replays the VM through the CLI verifier with no network or model-supplied pins", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () =>
    assert.fail("network"),
  );
  const client = await connect(t, example);
  const { tools } = await client.listTools();
  assert.ok(!tools.some((x) => x.name === balance));
  const tool = tools.find((x) => x.name === name);
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(tool.inputSchema.properties), ["orderSha256"]);
  const summary = verifyPurchaseSnapshotFiles(
    file(example, "order"),
    file(example, "result"),
    orderSha256,
    file(example, "snapshot"),
    snapshotSha256,
    programSha256,
    pins.resultSha256,
  );
  assert.ok(summary.snapshotMatched && summary.signaturesVerified);
  assert.equal(summary.resultDigestChecked, true);
  assert.equal(summary.reportedBlockTimeStatus, "unavailable");
  assert.equal(summary.scope, "reported-balances");
  assert.equal(summary.locked, "50000000");
  for (const key of [
    "programExecutionVerified",
    "executionVerified",
    "custodyVerified",
    "finalityVerified",
  ])
    assert.equal(summary[key], false);
  assert.deepEqual((await call(client)).content, [
    { type: "text", text: JSON.stringify(summary) },
  ]);
  for (const input of [
    {},
    { orderSha256: "../private-file" },
    { orderSha256: orderSha256.toUpperCase() },
    { orderSha256, snapshotSha256 },
    { orderSha256, programSha256 },
    { orderSha256, resultSha256: pins.resultSha256 },
    { orderSha256, blockTime: summary.now },
    { orderSha256, reportedBlockTimeStatus: "matched" },
    { orderSha256, approved: true },
    { orderSha256, record: { message: "private-log" } },
    { orderSha256, path: "private-file" },
  ]) {
    const error = await call(client, input);
    assert.equal(error.isError, true);
    assert.doesNotMatch(JSON.stringify(error), /private-log|private-file/);
  }
  await rejected(client, { orderSha256: wrong });
  assert.equal(network.mock.callCount(), 0);
});

test("both MCP and CLI checks enforce the exact fee even on a newly pinned, balanced report", async (t) => {
  const dir = inbox(t);
  const order = JSON.stringify({
    ...read(file(dir, "order")),
    format: "qavvi.launch-guard.order.v2",
    maxFeeLamports: "11000",
    expectedFeeLamports: "10000",
  });
  const id = hash(order);
  const base = join(dir, id);
  const args = [base + ".order.json", base + ".result.json", id];
  const capture = [base + ".snapshot.json", snapshotSha256, programSha256];
  writeFileSync(args[0], order);
  cpSync(file(dir, "snapshot"), capture[0]);

  for (const fee of [10000, 9999]) {
    // The VM charged zero. Adjust the buyer's debit to match each synthetic fee.
    const record = read(file(dir, "result"));
    record.meta.fee = fee;
    record.meta.postBalances[0] -= fee;
    record.meta.logMessages = ["private-provider-message"];
    const bytes = JSON.stringify(record);
    const resultSha256 = hash(bytes);
    writeFileSync(args[1], bytes);
    writeFileSync(
      join(dir, "pins.json"),
      JSON.stringify([{ ...pins, orderSha256: id, resultSha256 }]),
    );
    const legacy = await connect(t, dir, { guardInbox: dir });
    const pinned = await connect(t, undefined, { guardInbox: pinnedInbox(dir) });
    for (const [client, tool] of [
      [legacy, balance],
      [legacy, name],
      [pinned, balance],
    ]) {
      const reply = await call(client, { orderSha256: id }, tool);
      const command = tool === name ? "verify-snapshot" : "verify";
      const expectsPin = tool === name || client === pinned;
      const files = tool === name ? [...args, ...capture] : [...args];
      if (expectsPin) files.push("--result-sha256", resultSha256);
      const { status, stdout, stderr } = spawnSync(
        process.execPath,
        ["cli/launch-guard.mjs", command, ...files],
        { encoding: "utf8" },
      );
      if (fee !== 10000) {
        const text =
          tool === name ? failure : "Could not verify the local guarded purchase.";
        assert.equal(reply.isError, true);
        assert.deepEqual(reply.content, [{ type: "text", text }]);
        assert.equal(status, 1);
        assert.equal(stdout, "");
        assert.match(stderr, /^Could not verify the guarded purchase/);
        assert.doesNotMatch(stderr, /private-|9999|10000|\.json/);
        continue;
      }
      assert.equal(status, 0, stderr);
      assert.ok(!reply.isError);
      const report = JSON.parse(stdout);
      assert.deepEqual(reply.content, [
        { type: "text", text: JSON.stringify(report) },
      ]);
      assert.equal(report.resultSha256, resultSha256);
      assert.equal(report.resultDigestChecked, expectsPin ? true : undefined);
      assert.equal(report.exactFeeMatched, true);
      assert.equal(report.feeLamports, "10000");
      assert.equal(report.buyerDebitLamports, "20010000");
      assert.equal(report.snapshotMatched, tool === name ? true : undefined);
      assert.doesNotMatch(stdout, /private-provider-message/);
    }
  }
});

test("only the snapshot tool compares the pinned report time with the snapshot clock", async (t) => {
  const dir = inbox(t);
  const result = file(dir, "result");
  const record = read(result);
  const { now } = read(file(dir, "snapshot"));
  const original = await connect(t, dir);
  const baseline = JSON.parse((await call(original)).content[0].text);
  assert.ok(!Object.hasOwn(record, "blockTime"));
  assert.equal(baseline.reportedBlockTimeStatus, "unavailable");
  for (const blockTime of [null, now, String(now), now + 1]) {
    const bytes = JSON.stringify({ ...record, blockTime });
    const resultSha256 = hash(bytes);
    writeFileSync(result, bytes);
    writeFileSync(
      join(dir, "pins.json"),
      JSON.stringify([{ ...pins, resultSha256 }]),
    );
    await rejected(original);
    const client = await connect(t, dir, { guardInbox: dir });
    const balances = JSON.parse(
      (await call(client, { orderSha256 }, balance)).content[0].text,
    );
    assert.ok(balances.reportedBalancesMatch);
    assert.ok(!Object.hasOwn(balances, "reportedBlockTimeStatus"));
    assert.ok(!Object.hasOwn(balances, "resultDigestChecked"));
    if (blockTime === now + 1) {
      // Pinning the exact bytes cannot override a conflicting clock.
      await rejected(client);
      continue;
    }
    assert.deepEqual(JSON.parse((await call(client)).content[0].text), {
      ...baseline,
      resultSha256,
      reportedBlockTimeStatus: blockTime === null ? "unavailable" : "matched",
    });
  }
});

test("the operator must pin every file and build even when the balance-only tool succeeds", async (t) => {
  const dir = inbox(t);
  for (const key of Object.keys(pins)) {
    writeFileSync(
      join(dir, "pins.json"),
      JSON.stringify([{ ...pins, [key]: wrong }]),
    );
    const client = await connect(t, dir, { guardInbox: dir });
    await rejected(client);
    const report = JSON.parse(
      (await call(client, { orderSha256 }, balance)).content[0].text,
    );
    assert.ok(report.reportedBalancesMatch);
    assert.ok(!Object.hasOwn(report, "snapshotMatched"));
  }
});

test("approval pins stay fixed until restart and evidence is reread without exposing provider text", async (t) => {
  const dir = inbox(t);
  const client = await connect(t, dir);
  assert.ok(!(await call(client)).isError);
  const result = file(dir, "result");
  const record = read(result);
  record.meta.logMessages = ["private-provider-message"];
  const changed = JSON.stringify(record);
  writeFileSync(result, changed);
  writeFileSync(
    join(dir, "pins.json"),
    JSON.stringify([{ ...pins, resultSha256: hash(changed) }]),
  );
  await rejected(client);
  const restarted = await connect(t, dir);
  const reply = await call(restarted);
  assert.equal(JSON.parse(reply.content[0].text).resultSha256, hash(changed));
  assert.doesNotMatch(
    JSON.stringify(reply),
    /private-provider-message|logMessages|transaction|publicKeys/,
  );
  const snap = file(dir, "snapshot");
  const altered = JSON.stringify({ ...read(snap), slot: 1001 });
  writeFileSync(snap, altered);
  writeFileSync(
    join(dir, "pins.json"),
    JSON.stringify([
      {
        ...pins,
        resultSha256: hash(changed),
        snapshotSha256: hash(altered),
      },
    ]),
  );
  // A matching file digest cannot excuse a conflict with the purchase slot.
  await rejected(await connect(t, dir));
});

test("malformed operator configuration stops startup without leaking paths", (t) => {
  const dir = inbox(t);
  const manifest = join(dir, "pins.json");
  const invalid = (path) =>
    assert.throws(() => createServer({}, { guardSnapshotInbox: path }), {
      message: configError,
    });
  for (const path of ["", "relative", join(dir, "private-file"), manifest])
    invalid(path);
  const text = JSON.stringify([pins]);
  for (const bad of [
    "[]",
    "{}",
    "[null]",
    JSON.stringify([pins, pins]),
    JSON.stringify([{ ...pins, path: "private-file" }]),
    text.replace(
      '"orderSha256"',
      '"orderSha256":"' + wrong + '","orderSha256"',
    ),
    text.replace("resultSha256", "result\\u0053ha256"),
    text.replace(programSha256, programSha256.toUpperCase()),
    text.replace(snapshotSha256, "../private-file"),
    Buffer.from([0xff]),
    " ".repeat(65537 - text.length) + text,
    ...Object.keys(pins).map((key) =>
      JSON.stringify([{ ...pins, [key]: undefined }]),
    ),
  ]) {
    writeFileSync(manifest, bad);
    invalid(dir);
  }
  unlinkSync(manifest);
  invalid(dir);
  symlinkSync(join(example, "pins.json"), manifest);
  invalid(dir);
  const run = spawnSync(process.execPath, ["bin/qavvi.mjs", "mcp"], {
    env: { QAVVI_GUARD_SNAPSHOT_INBOX: dir },
    encoding: "utf8",
  });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, "");
  assert.equal(run.stderr.trim(), configError);
});

test("snapshot reader rejects symlinked or replaced inputs, even with identical contents", async (t) => {
  const dir = inbox(t);
  const client = await connect(t, dir);
  for (const kind of ["order", "result", "snapshot"]) {
    const entry = file(dir, kind);
    unlinkSync(entry);
    await rejected(client);
    symlinkSync(file(example, kind), entry);
    await rejected(client);
    unlinkSync(entry);
    cpSync(file(example, kind), entry);
  }
  renameSync(dir, dir + "-old");
  symlinkSync(example, dir, "dir");
  await rejected(client);
  assert.throws(() => createServer({}, { guardSnapshotInbox: dir + "/" }), {
    message: configError,
  });
  unlinkSync(dir);
  cpSync(example, dir, { recursive: true });
  await rejected(client);
});

test("stdio snapshot verification requires its own explicit opt-in", async () => {
  for (const enabled of [false, true]) {
    const client = new Client({ name: "snapshot-stdio", version: "1" });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [resolve("bin/qavvi.mjs"), "mcp"],
      env: enabled
        ? { QAVVI_GUARD_SNAPSHOT_INBOX: example }
        : { QAVVI_GUARD_INBOX: example },
    });
    try {
      await client.connect(transport);
      const tools = (await client.listTools()).tools.map((entry) => entry.name);
      assert.equal(tools.includes(name), enabled);
      assert.equal(tools.includes(balance), !enabled);
      if (enabled) {
        const report = JSON.parse((await call(client)).content[0].text);
        assert.ok(report.snapshotMatched);
        assert.equal(report.resultSha256, pins.resultSha256);
        assert.equal(report.resultDigestChecked, true);
      }
    } finally {
      await client.close();
    }
  }
});
