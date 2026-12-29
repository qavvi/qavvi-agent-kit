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
import { verifyPurchaseSnapshotFiles } from "../cli/guarded-report.mjs";
import { createServer } from "../src/mcp.mjs";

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
    const client = await connect(t, dir, { guardInbox: dir });
    for (const tool of [balance, name]) {
      const reply = await call(client, { orderSha256: id }, tool);
      const command = tool === name ? "verify-snapshot" : "verify";
      const files = tool === name
        ? [...args, ...capture, "--result-sha256", resultSha256]
        : args;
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
      assert.equal(report.resultDigestChecked, tool === name ? true : undefined);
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
