import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { inspectReadiness, parseReadinessRecord } from "../src/capsules/readiness.js";
import { readPacket } from "../cli/vote-input.mjs";
import { createServer } from "../src/mcp.mjs";

const name = "verify_transaction_readiness";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const swapFile = resolve("examples/quantum-readiness/evidence/rpc/06-swap.json");
const swap = readFileSync(swapFile);
const two = readFileSync("examples/solana/edgenet-two-signers.bin");
const [payer, cosigner] = inspectReadiness(two).signers;
const approved = {
  file: swapFile,
  sha256: sha(swap),
  expectedFeePayer: inspectReadiness(parseReadinessRecord(swap).wire).feePayer,
};
const call = (c, args = {}) => c.callTool({ name, arguments: args });
const client = () => new Client({ name: "readiness-test", version: "1" });

function fileIn(t, bytes, suffix = ".bin") {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-archive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "approved" + suffix);
  writeFileSync(file, bytes);
  return { file, sha256: sha(bytes), expectedFeePayer: payer.address };
}

async function connect(t, readiness) {
  const server = createServer({}, { readiness });
  const c = client();
  const [a, b] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await c.close();
    await server.close();
  });
  await server.connect(a);
  await c.connect(b);
  return c;
}

async function result(c) {
  const reply = await call(c);
  assert.ok(!reply.isError);
  assert.equal(reply.content.length, 1);
  return JSON.parse(reply.content[0].text);
}

async function rejected(c) {
  const reply = await call(c);
  assert.equal(reply.isError, true);
  assert.deepEqual(reply.content, [
    { type: "text", text: "Could not verify the approved readiness file." },
  ]);
}

test("readiness is opt-in, offline and reports the v1 payer policy separately from valid signatures", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const defaults = (await (await connect(t)).listTools()).tools;
  assert.equal(defaults.length, 8);
  const c = await connect(t, approved);
  const tools = (await c.listTools()).tools;
  assert.deepEqual(tools.filter((tool) => tool.name !== name), defaults);
  const tool = tools.find((entry) => entry.name === name);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.openWorldHint, false);
  assert.deepEqual(tool.inputSchema.properties, {});
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(await result(c), {
    scope: "signed-transaction-only",
    signaturesVerified: true,
    feePayerMatched: true,
    feePayerScheme: "Ed25519",
    format: "v1",
    mlDsa44: 0,
    ed25519: 1,
    wireBytes: 1579,
    projectedBytes: 5249,
    remainingBytes: 2943,
    requiresMlDsa44Payer: true,
    passesPolicy: false,
    issues: ["payer-not-ml"],
    executionVerified: false,
    settlementVerified: false,
    currentAuthorityVerified: false,
  });
  for (const args of [
    { file: swapFile }, { sha256: approved.sha256 }, { expectedFeePayer: payer.address },
    { requireMlDsa44Payer: false }, { [payer.address]: "untrusted" },
  ]) {
    const reply = await call(c, args);
    assert.equal(reply.isError, true);
    for (const value of [swapFile, approved.sha256, payer.address])
      assert.ok(!JSON.stringify(reply).includes(value));
  }
  assert.equal(network.mock.callCount(), 0);
});

test("Edgenet requires signer zero and an immutable operator digest on every call", async (t) => {
  const pins = fileIn(t, two);
  const c = await connect(t, pins);
  const summary = await result(c);
  assert.equal(summary.passesPolicy, true);
  assert.equal(summary.mlDsa44, 2);
  assert.equal(summary.remainingBytes, 333);
  assert.equal(summary.settlementVerified, false);
  await rejected(await connect(t, { ...pins, expectedFeePayer: cosigner.address }));
  await rejected(await connect(t, { ...pins, sha256: approved.sha256 }));
  const changed = Buffer.from(two);
  changed[changed.length - 1] ^= 1;
  writeFileSync(pins.file, changed);
  pins.sha256 = sha(changed);
  await rejected(c);
  await rejected(await connect(t, pins));
  writeFileSync(pins.file, two);
  pins.expectedFeePayer = cosigner.address;
  assert.deepEqual(await result(c), summary);
});

test("mixed signer projection can pass with a classical cosigner", async (t) => {
  const row = JSON.parse(readFileSync("tests/interop/solana-kit/fixtures/mixed.json"))[0];
  const pins = fileIn(t, Buffer.from(row.wireBase64, "base64"));
  const report = await result(await connect(t, { ...pins, expectedFeePayer: row.payer }));
  assert.equal(report.feePayerScheme, "ML-DSA-44");
  assert.equal(report.ed25519, 1);
  assert.equal(report.passesPolicy, true);
  assert.equal(report.remainingBytes, 528);
});

test("invalid configuration never starts an unpinned checker", () => {
  for (const readiness of [
    null, {}, Object.create(approved), { ...approved, file: "relative.json" },
    { ...approved, file: "/tmp/archive.txt" }, { ...approved, sha256: undefined },
    { ...approved, sha256: approved.sha256 + "\n" }, { ...approved, expectedFeePayer: "" },
    { ...approved, expectedFeePayer: "1".repeat(32) }, { ...approved, requireMlDsa44Payer: false },
  ]) assert.throws(() => createServer({}, { readiness }), {
    message: "Invalid readiness file or pins.",
  });
});

test("reject malformed records, replacement bytes, links and oversized inputs without echoing file details", async (t) => {
  const pins = { ...fileIn(t, swap, ".json"), expectedFeePayer: approved.expectedFeePayer };
  const c = await connect(t, pins);
  const text = swap.toString();
  const padded = text + "\n";
  writeFileSync(pins.file, padded);
  await rejected(c);
  assert.equal((await result(await connect(t, { ...pins, sha256: sha(padded) }))).format, "v1");
  for (const bytes of [
    text.replace("{", '{"transaction":null,'),
    text.replace("{", '{"transactionId":"spoof",'),
    JSON.stringify({ result: JSON.parse(swap) }),
    text.padEnd(65537),
  ]) {
    writeFileSync(pins.file, bytes);
    await rejected(await connect(t, { ...pins, sha256: sha(bytes) }));
  }
  rmSync(pins.file);
  await rejected(c);
  symlinkSync(swapFile, pins.file);
  await rejected(c);
  rmSync(pins.file);
  writeFileSync(pins.file, swap);
  linkSync(pins.file, pins.file + ".link");
  await rejected(c);
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(8193), swap])
    await rejected(await connect(t, fileIn(t, bytes)));
});

test("the open descriptor must still identify the approved single-link file", (t) => {
  const { file } = fileIn(t, two);
  const other = fileIn(t, two);
  const checked = lstatSync(file, { bigint: true });
  assert.deepEqual(readPacket(file, 8192, checked), two);
  // Even a replacement with identical bytes must match the pre-open identity.
  assert.throws(() => readPacket(other.file, 8192, checked));
  linkSync(file, file + ".link");
  assert.throws(() => readPacket(file, 8192, checked));
});

test("stdio enables the same tool only with all three operator settings", async () => {
  const env = {
    QAVVI_READINESS_FILE: approved.file,
    QAVVI_READINESS_SHA256: approved.sha256,
    QAVVI_READINESS_FEE_PAYER: approved.expectedFeePayer,
  };
  const args = [resolve("bin/qavvi.mjs"), "mcp"];
  for (const partial of [{ QAVVI_READINESS_FILE: "" }, { ...env, QAVVI_READINESS_SHA256: undefined }]) {
    const run = spawnSync(process.execPath, args, { env: partial, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /Invalid readiness file or pins/);
    for (const value of Object.values(env)) assert.ok(!run.stderr.includes(value));
  }
  for (const enabled of [false, true]) {
    const c = client();
    try {
      await c.connect(new StdioClientTransport({
        command: process.execPath, args, env: enabled ? env : {},
      }));
      assert.equal((await c.listTools()).tools.some((tool) => tool.name === name), enabled);
      if (enabled) assert.deepEqual((await result(c)).issues, ["payer-not-ml"]);
    } finally {
      await c.close();
    }
  }
});
