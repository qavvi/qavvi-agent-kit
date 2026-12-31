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
import { readinessFromEnvironment } from "../src/readiness-mcp.mjs";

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
const order = Object.freeze({
  sender: "DB5Ye6VwZCGMnNzsGVuogg1ysGVPdGWJsaMQcfSVT2sL",
  recipient: "H6JENrXn4t75FSeYDHMxUBYQdTPQp1twK3YzRNpqA7sK",
  lamports: "1000000",
});
const transfer = {
  file: resolve("benchmarks/readiness-transfer.json"),
  sha256: "4d7cba9633dffaa285035452737f13502359b6197c573109f03c107d7e2b33a5",
  expectedFeePayer: order.sender,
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

test("a wire digest distinguishes valid signatures with the same ID across approved archives", async (t) => {
  const [first, second] = JSON.parse(readFileSync("tests/interop/solana-kit/fixtures/mixed.json"));
  const inspect = (row) => inspectReadiness(Buffer.from(row.wireBase64, "base64"));
  const { transactionId } = inspect(first);
  assert.equal(transactionId, inspect(second).transactionId);
  assert.notEqual(first.wireSha256, second.wireSha256);
  const archive = (row) => ({
    ...fileIn(t, JSON.stringify({
      transactionId, transaction: [row.wireBase64, "base64"], version: 2,
      wireSha256: first.wireSha256, wireDigestChecked: true,
    }), ".json"),
    expectedFeePayer: row.payer,
  });
  const a = archive(first), b = archive(second);
  const before = await result(await connect(t, a));
  assert.equal(Object.hasOwn(before, "wireDigestChecked"), false);
  assert.deepEqual(await result(await connect(t, b)), before);
  const pins = { ...a, wireSha256: first.wireSha256 };
  const c = await connect(t, pins);
  pins.wireSha256 = second.wireSha256;
  const checked = { ...before, wireDigestChecked: true };
  assert.deepEqual(await result(c), checked);
  assert.deepEqual(await result(await connect(t, { ...b, wireSha256: second.wireSha256 })), checked);
  const stale = await connect(t, { ...b, wireSha256: first.wireSha256 });
  await rejected(stale);
  for (const args of [{ wireSha256: second.wireSha256 }, { wireDigestChecked: true }]) {
    const reply = await call(stale, args);
    assert.equal(reply.isError, true);
    for (const pin of [first.wireSha256, second.wireSha256, b.sha256, b.file, transactionId])
      assert.ok(!JSON.stringify(reply).includes(pin));
  }
  // Formatting changed. The wire still matches, but the operator must approve the new archive.
  const padded = readFileSync(a.file, "utf8") + "\n";
  writeFileSync(a.file, padded);
  await rejected(c);
  assert.deepEqual(await result(await connect(t, {
    ...a, sha256: sha(padded), wireSha256: first.wireSha256,
  })), checked);
});

test("binary wire pins supplement file, signature and payer checks", async (t) => {
  const file = fileIn(t, two);
  const pins = { ...file, wireSha256: file.sha256 };
  assert.deepEqual(await result(await connect(t, pins)), {
    ...await result(await connect(t, file)), wireDigestChecked: true,
  });
  await rejected(await connect(t, { ...pins, wireSha256: transfer.sha256 }));
  await rejected(await connect(t, { ...pins, sha256: transfer.sha256 }));
  await rejected(await connect(t, { ...pins, expectedFeePayer: cosigner.address }));
  const changed = Buffer.from(two);
  changed[changed.length - 1] ^= 1;
  await rejected(await connect(t, { ...fileIn(t, changed), wireSha256: sha(changed) }));
});

test("wire digest settings cannot silently disable verification or replace required pins", () => {
  const setting = "QAVVI_READINESS_WIRE_SHA256";
  const env = {
    QAVVI_READINESS_FILE: transfer.file, QAVVI_READINESS_SHA256: transfer.sha256,
    QAVVI_READINESS_FEE_PAYER: transfer.expectedFeePayer,
  };
  const invalid = (input) => assert.throws(input, { message: "Invalid readiness file or pins." });
  const badConfig = (readiness) => invalid(() => createServer({}, { readiness }));
  const badEnv = (input) => invalid(() => createServer({}, { readiness: readinessFromEnvironment(input) }));
  const pin = transfer.sha256;
  badEnv({ [setting]: pin });
  badConfig({ file: transfer.file, expectedFeePayer: order.sender, wireSha256: pin });
  for (const value of [undefined, null, true, [pin], "", pin.toUpperCase(), pin.slice(1), pin + "\n"]) {
    badConfig({ ...transfer, wireSha256: value });
    badEnv({ ...env, [setting]: value });
  }
  let reads = 0;
  for (const [base, key, reject] of [[transfer, "wireSha256", badConfig], [env, setting, badEnv]]) {
    reject(Object.assign(Object.create({ [key]: pin }), base));
    reject(Object.defineProperty({ ...base }, key, { value: pin }));
    reject({ ...base, get [key]() { reads++; return pin; } });
  }
  assert.equal(reads, 0);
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

test("an operator can bind a direct SOL order without exposing it to the agent", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const before = await result(await connect(t, transfer));
  assert.equal(Object.hasOwn(before, "solTransferMatched"), false);
  const pins = { ...transfer, expectedSolTransfer: { ...order } };
  const c = await connect(t, pins);
  pins.expectedSolTransfer.lamports = "2";
  pins.expectedSolTransfer = undefined;
  const report = await result(c);
  assert.deepEqual(report, {
    ...before, solTransferMatched: true, solSenderScheme: "ML-DSA-44", requiresMlDsa44Sender: false,
  });
  assert.equal(report.passesPolicy, true);
  assert.equal(report.settlementVerified, false);
  for (const args of [{ ...order }, { expectedSolTransfer: order }, { lamports: "2" }]) {
    const reply = await call(c, args);
    assert.equal(reply.isError, true);
    for (const pin of [transfer.file, transfer.sha256, ...Object.values(order)])
      assert.ok(!JSON.stringify(reply).includes(pin));
  }
  for (const change of [
    { sender: cosigner.address }, { recipient: cosigner.address }, { lamports: "1000001" },
  ]) {
    const bad = { ...order, ...change };
    const wrong = await connect(t, { ...transfer, expectedSolTransfer: bad });
    Object.assign(bad, order);
    await rejected(wrong);
  }
  for (const other of [approved, { ...transfer, sha256: approved.sha256 },
    { ...transfer, expectedFeePayer: cosigner.address }])
    await rejected(await connect(t, { ...other, expectedSolTransfer: order }));
  assert.equal(network.mock.callCount(), 0);
});

test("the operator can require an ML sender even when the sponsor and reported fee pass", async (t) => {
  const row = JSON.parse(readFileSync("tests/interop/solana-kit/fixtures/mixed.json"))[0];
  const pins = {
    ...fileIn(t, Buffer.from(row.wireBase64, "base64")),
    expectedFeePayer: row.payer,
    expectedSolTransfer: {
      sender: "Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew",
      recipient: "79cu2QNvp92chEmBhBgcUfERDT9KHnUcr8eiJb5WzKML",
      lamports: "1",
    },
  };
  assert.notEqual(row.payer, pins.expectedSolTransfer.sender);
  const observed = await result(await connect(t, pins));
  assert.equal(observed.solTransferMatched, true);
  assert.equal(observed.solSenderScheme, "Ed25519");
  assert.equal(observed.requiresMlDsa44Sender, false);
  assert.equal(observed.feePayerScheme, "ML-DSA-44");
  assert.equal(observed.passesPolicy, true);
  const config = { ...pins, requireMlDsa44Sender: true };
  const strict = await connect(t, config);
  config.requireMlDsa44Sender = false;
  const failed = await result(strict);
  assert.deepEqual(failed, {
    ...observed, requiresMlDsa44Sender: true, passesPolicy: false, issues: ["sender-not-ml"],
  });
  for (const args of [
    { requireMlDsa44Sender: false }, { requiresMlDsa44Sender: false },
    { solSenderScheme: "ML-DSA-44" }, { expectedSolTransfer: pins.expectedSolTransfer },
  ]) {
    const reply = await call(strict, args);
    assert.equal(reply.isError, true);
    for (const pin of [row.payer, pins.expectedSolTransfer.sender, pins.expectedSolTransfer.recipient])
      assert.ok(!JSON.stringify(reply).includes(pin));
  }
  assert.deepEqual(await result(strict), failed);
  await rejected(await connect(t, {
    ...pins, requireMlDsa44Sender: true,
    expectedSolTransfer: { ...pins.expectedSolTransfer, sender: row.payer },
  }));
  // Synthetic balance evidence for the archived mixed-signature wire.
  const record = {
    slot: 1, version: 2, transaction: [row.wireBase64, "base64"], solSenderScheme: "ML-DSA-44",
    meta: {
      fee: 10000, err: null, preBalances: [2000000, 2000000, 2000000, 1],
      postBalances: [1990000, 1999999, 2000001, 1],
    },
  };
  const sponsor = (wireSha256 = row.wireSha256, extra = {}) => connect(t, {
    ...fileIn(t, JSON.stringify(record), ".json"), expectedFeePayer: row.payer,
    wireSha256, ...extra,
    expectedSolTransfer: pins.expectedSolTransfer, maxFeeLamports: "10000", requireMlDsa44Sender: true,
  });
  const replay = await result(await sponsor());
  assert.deepEqual(replay, {
    ...failed, scope: "signed-transaction-and-reported-balances",
    balanceReplayVerified: true, feeWithinLimit: true, wireDigestChecked: true,
  });
  const paymentSlotWindow = { firstSlot: 1, lastSlot: 1 };
  assert.deepEqual(await result(await sponsor(row.wireSha256, { paymentSlotWindow })), {
    ...replay, reportedSlotInWindow: true,
  });
  await rejected(await sponsor(transfer.sha256));
  record.meta.postBalances[0]++;
  record.meta.postBalances[1]--;
  await rejected(await sponsor());
});

test("a matched self-funded transfer can fail both payer and sender policies", async (t) => {
  const file = resolve("examples/solana/public-payment/transaction.json");
  const sender = "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk";
  const classic = {
    file, sha256: sha(readFileSync(file)), expectedFeePayer: sender,
    expectedSolTransfer: {
      sender, recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ", lamports: "47729801",
    },
  };
  const report = await result(await connect(t, classic));
  assert.equal(report.solTransferMatched, true);
  assert.equal(report.passesPolicy, false);
  assert.deepEqual(report.issues, ["payer-not-ml"]);
  assert.equal(report.executionVerified, false);
  const replay = await result(await connect(t, { ...classic, maxFeeLamports: "5000" }));
  assert.equal(replay.feeWithinLimit, true);
  assert.equal(replay.passesPolicy, false);
  assert.deepEqual(replay.issues, ["payer-not-ml"]);
  const both = await result(await connect(t, {
    ...classic, maxFeeLamports: "5000", requireMlDsa44Sender: true,
  }));
  assert.deepEqual(both, {
    ...replay, requiresMlDsa44Sender: true, solSenderScheme: "Ed25519",
    issues: ["payer-not-ml", "sender-not-ml"],
  });
  for (const pin of [classic.file, classic.sha256, ...Object.values(classic.expectedSolTransfer), "5000"])
    assert.ok(!JSON.stringify(both).includes(pin));
});

test("sender enforcement requires an explicit operator boolean and an approved SOL order", async (t) => {
  const invalid = (readiness) => assert.throws(() => createServer({}, { readiness }), {
    message: "Invalid readiness file or pins.",
  });
  const pins = { ...transfer, expectedSolTransfer: order };
  invalid({ ...transfer, requireMlDsa44Sender: true });
  invalid({ requireMlDsa44Sender: false });
  for (const requireMlDsa44Sender of [undefined, null, 0, 1, "true", "false", ""])
    invalid({ ...pins, requireMlDsa44Sender });
  let reads = 0;
  invalid(Object.assign(Object.create({ requireMlDsa44Sender: false }), pins));
  invalid(Object.defineProperty({ ...pins }, "requireMlDsa44Sender", { value: true }));
  invalid({ ...pins, get requireMlDsa44Sender() { reads++; return false; } });
  assert.equal(reads, 0);
  assert.deepEqual(await result(await connect(t, { ...transfer, requireMlDsa44Sender: false })),
    await result(await connect(t, transfer)));
  const strict = await result(await connect(t, { ...pins, requireMlDsa44Sender: true }));
  assert.equal(strict.solSenderScheme, "ML-DSA-44");
  assert.equal(strict.requiresMlDsa44Sender, true);
  assert.equal(strict.passesPolicy, true);
});

test("the sender environment flag accepts only explicit true or false strings when set", () => {
  const setting = "QAVVI_READINESS_REQUIRE_ML_SENDER";
  const env = {
    QAVVI_READINESS_FILE: transfer.file, QAVVI_READINESS_SHA256: transfer.sha256,
    QAVVI_READINESS_FEE_PAYER: transfer.expectedFeePayer,
  };
  const invalid = (input) => assert.throws(() =>
    createServer({}, { readiness: readinessFromEnvironment(input) }), /Invalid readiness file or pins/);
  invalid({ [setting]: "false" });
  invalid({ ...env, [setting]: "true" });
  for (const value of ["", "False", "TRUE", "0", "1", "false ", false, true, undefined])
    invalid({ ...env, [setting]: value });
  let reads = 0;
  invalid(Object.assign(Object.create({ [setting]: "false" }), env));
  invalid({ ...env, get [setting]() { reads++; return "false"; } });
  assert.equal(reads, 0);
  assert.deepEqual(readinessFromEnvironment({ ...env, [setting]: "false" }),
    { ...transfer, requireMlDsa44Sender: false });
});

test("missing, computed or ambiguous order terms cannot silently disable the check", () => {
  let reads = 0;
  const invalid = (readiness) => assert.throws(() => createServer({}, { readiness }), {
    message: "Invalid readiness file or pins.",
  });
  invalid(Object.assign(Object.create({ expectedSolTransfer: order }), transfer));
  invalid({ ...transfer, get expectedSolTransfer() { reads++; return order; } });
  for (const expectedSolTransfer of [
    undefined, null, Object.create(order), { ...order, extra: true },
    { ...order, get sender() { reads++; return order.sender; } },
    { ...order, sender: order.recipient }, { ...order, sender: "1".repeat(32) },
    { ...order, recipient: "" }, { sender: order.sender, recipient: order.recipient },
    ...[1, "", "0", "01", "-1", "18446744073709551616"].map((lamports) => ({ ...order, lamports })),
  ]) invalid({ ...transfer, expectedSolTransfer });
  assert.equal(reads, 0);
});

test("stdio requires every order field once any is set and redacts mismatches", async () => {
  const base = {
    QAVVI_READINESS_FILE: transfer.file,
    QAVVI_READINESS_SHA256: transfer.sha256,
    QAVVI_READINESS_FEE_PAYER: transfer.expectedFeePayer,
  };
  const terms = {
    QAVVI_READINESS_SENDER: order.sender,
    QAVVI_READINESS_RECIPIENT: order.recipient,
    QAVVI_READINESS_LAMPORTS: order.lamports,
  };
  const env = { ...base, ...terms };
  assert.deepEqual(readinessFromEnvironment(base), transfer);
  assert.deepEqual(readinessFromEnvironment(env), { ...transfer, expectedSolTransfer: order });
  for (const key of Object.keys(env)) {
    const partial = { ...env };
    delete partial[key];
    assert.throws(() => createServer({}, { readiness: readinessFromEnvironment(partial) }),
      /Invalid readiness file or pins/);
  }
  const args = [resolve("bin/qavvi.mjs"), "mcp"];
  for (const partial of [terms, { ...base, QAVVI_READINESS_LAMPORTS: "" }]) {
    const run = spawnSync(process.execPath, args, { env: partial, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /Invalid readiness file or pins/);
    for (const pin of Object.values(env)) assert.ok(!run.stderr.includes(pin));
  }
  for (const lamports of [order.lamports, "1000001"]) {
    const c = client();
    try {
      await c.connect(new StdioClientTransport({
        command: process.execPath, args, env: { ...env, QAVVI_READINESS_LAMPORTS: lamports },
      }));
      if (lamports === order.lamports) {
        const report = await result(c);
        assert.equal(report.solTransferMatched, true);
        for (const pin of Object.values(env)) assert.ok(!JSON.stringify(report).includes(pin));
      } else await rejected(c);
    } finally {
      await c.close();
    }
  }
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

test("stdio enables readiness with the three required pins alone", async () => {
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

const budget = { ...transfer, expectedSolTransfer: order, maxFeeLamports: "5000" };
const exact = Object.freeze({ firstSlot: 851974, lastSlot: 851974 });

function referenceIn(t, bytes) {
  const { file, sha256 } = fileIn(t, bytes, ".json");
  return { solReferenceFile: file, solReferenceSha256: sha256 };
}

test("SOL reference forces both replays and captures operator pins without exposing either file", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const bytes = readFileSync(transfer.file);
  const reference = referenceIn(t, bytes);
  const pins = { ...transfer, expectedSolTransfer: order, ...reference };
  const single = await result(await connect(t, { ...transfer, expectedSolTransfer: order }));
  const paired = await connect(t, pins);
  pins.solReferenceFile = resolve("other-private-file.json");
  pins.solReferenceSha256 = "0".repeat(64);
  const expected = {
    ...single, scope: "signed-transaction-and-reported-balances",
    balanceReplayVerified: true, solReferenceMatched: true,
  };
  assert.deepEqual(await result(paired), expected);
  for (const args of [reference, { solReferenceMatched: true }, { solReferenceFile: transfer.file }]) {
    const reply = await call(paired, args);
    assert.equal(reply.isError, true);
    for (const secret of [transfer.file, ...Object.values(reference)]) assert.ok(!JSON.stringify(reply).includes(secret));
  }
  writeFileSync(reference.solReferenceFile, Buffer.concat([bytes, Buffer.from(" ")]));
  await rejected(paired);
  writeFileSync(reference.solReferenceFile, bytes);
  assert.deepEqual(await result(paired), expected);
  const combined = {
    ...budget, ...reference, wireSha256: sha(parseReadinessRecord(bytes).wire),
    maxComputeUnits: 150, paymentSlotWindow: exact,
  };
  assert.deepEqual(await result(await connect(t, combined)), {
    ...expected, feeWithinLimit: true, reportedSlotInWindow: true, wireDigestChecked: true,
    reportedComputeWithinLimit: true,
  });
  for (const change of [
    { expectedSolTransfer: { ...order, lamports: "2" } }, { maxComputeUnits: 149 },
    { maxFeeLamports: "4999" }, { wireSha256: "0".repeat(64) },
    { paymentSlotWindow: { firstSlot: 1, lastSlot: 2 } },
  ]) await rejected(await connect(t, { ...combined, ...change }));
  assert.equal(network.mock.callCount(), 0);
});

test("agreement and an operator ceiling cannot override the signed compute limit", async (t) => {
  const record = JSON.parse(readFileSync(transfer.file));
  record.meta.computeUnitsConsumed = 20_001;
  const pins = {
    ...fileIn(t, JSON.stringify(record), ".json"), expectedFeePayer: order.sender,
    expectedSolTransfer: order, ...referenceIn(t, JSON.stringify(record, null, 2)),
  };
  await rejected(await connect(t, pins));
  await rejected(await connect(t, { ...pins, maxComputeUnits: 30_000 }));
});

test("malformed transaction positions fail even without a second SOL observation", async (t) => {
  const record = JSON.parse(readFileSync(transfer.file));
  const file = fileIn(t, JSON.stringify({ ...record, transactionIndex: "0" }), ".json");
  const pins = { ...file, expectedFeePayer: order.sender };
  await rejected(await connect(t, pins));
  await rejected(await connect(t, { ...pins, expectedSolTransfer: order, maxFeeLamports: "5000" }));
});

test("SOL reference rejects any divergent reported position, usage or account balance", async (t) => {
  const original = JSON.parse(readFileSync(transfer.file));
  const check = (a, b) => connect(t, {
    ...fileIn(t, JSON.stringify(a), ".json"), expectedFeePayer: order.sender, expectedSolTransfer: order,
    ...referenceIn(t, JSON.stringify(b)),
  });
  for (const change of [
    r => r.slot++, r => r.transactionIndex++, r => delete r.transactionIndex,
    r => r.transactionIndex = "0", r => r.meta.computeUnitsConsumed = 0,
    r => delete r.meta.computeUnitsConsumed, r => r.meta.computeUnitsConsumed = "150",
    r => { r.meta.fee++; r.meta.postBalances[0]--; },
    ...[0, 1, 2].map(i => r => { r.meta.preBalances[i]++; r.meta.postBalances[i]++; }),
  ]) {
    const changed = structuredClone(original);
    change(changed);
    await rejected(await check(original, changed));
    await rejected(await check(changed, original));
  }
  const none = structuredClone(original);
  delete none.meta.computeUnitsConsumed;
  delete none.transactionIndex;
  const empty = structuredClone(none);
  empty.transactionIndex = null;
  empty.meta.computeUnitsConsumed = null;
  empty.meta.logMessages = ["private provider text"];
  const match = await result(await check(none, empty));
  assert.equal(match.solReferenceMatched, true);
  assert.ok(!JSON.stringify(match).includes("private provider text"));
  const failed = structuredClone(original);
  failed.meta.err = "InsufficientFundsForFee";
  failed.meta.status = { Err: failed.meta.err };
  failed.meta.postBalances = [...failed.meta.preBalances];
  failed.meta.postBalances[0] -= failed.meta.fee;
  await rejected(await check(failed, failed));
  const malformed = { ...original, transactionIndex: "0" };
  await rejected(await check(malformed, malformed));
});

test("SOL reference requires identical signature bytes even for the same verified transaction ID", async (t) => {
  const [first, second] = JSON.parse(readFileSync("tests/interop/solana-kit/fixtures/mixed.json"));
  // Synthetic balance evidence for two signed versions of the same sponsored message.
  const bytes = row => JSON.stringify({
    slot: 1, version: 2, transaction: [row.wireBase64, "base64"],
    meta: { fee: 10000, err: null, preBalances: [20000, 5, 0, 1], postBalances: [10000, 4, 1, 1] },
  });
  const pins = {
    ...fileIn(t, bytes(first), ".json"), expectedFeePayer: first.payer, requireMlDsa44Sender: true,
    expectedSolTransfer: {
      sender: "Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew",
      recipient: "79cu2QNvp92chEmBhBgcUfERDT9KHnUcr8eiJb5WzKML", lamports: "1",
    },
  };
  const report = await result(await connect(t, { ...pins, ...referenceIn(t, bytes(first)) }));
  assert.equal(report.solReferenceMatched, true);
  assert.equal(report.passesPolicy, false);
  assert.deepEqual(report.issues, ["sender-not-ml"]);
  await rejected(await connect(t, { ...pins, ...referenceIn(t, bytes(second)) }));
});

test("SOL reference compares archived mainnet transaction results separately from migration policy", async (t) => {
  const tx = name => JSON.stringify(JSON.parse(readFileSync("examples/solana/public-payment/" + name + ".json")).transaction);
  const sender = "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk";
  const pins = {
    ...fileIn(t, tx("record"), ".json"), expectedFeePayer: sender,
    expectedSolTransfer: { sender, recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ", lamports: "47729801" },
    ...referenceIn(t, tx("reference")),
  };
  const report = await result(await connect(t, pins));
  assert.equal(report.solReferenceMatched, true);
  assert.equal(report.balanceReplayVerified, true);
  assert.equal(report.passesPolicy, false);
  assert.deepEqual(report.issues, ["payer-not-ml"]);
  assert.equal(report.executionVerified, false);
  assert.equal(report.settlementVerified, false);
  assert.equal(report.currentAuthorityVerified, false);
  const alt = resolve("examples/solana/public-payment/transaction.json");
  // This archive also reports compute units. The two projections above omit them.
  await rejected(await connect(t, { ...pins, solReferenceFile: alt, solReferenceSha256: sha(readFileSync(alt)) }));
});

test("SOL reference requires two private operator file pins and all three terms at startup", (t) => {
  const ref = referenceIn(t, readFileSync(transfer.file));
  const pins = { ...transfer, expectedSolTransfer: order, ...ref };
  const file = "QAVVI_READINESS_SOL_REFERENCE_FILE", hash = "QAVVI_READINESS_SOL_REFERENCE_SHA256";
  const env = {
    QAVVI_READINESS_FILE: transfer.file, QAVVI_READINESS_SHA256: transfer.sha256,
    QAVVI_READINESS_FEE_PAYER: order.sender, QAVVI_READINESS_SENDER: order.sender,
    QAVVI_READINESS_RECIPIENT: order.recipient, QAVVI_READINESS_LAMPORTS: order.lamports,
    [file]: ref.solReferenceFile, [hash]: ref.solReferenceSha256,
  };
  assert.deepEqual(readinessFromEnvironment(env), pins);
  const invalid = readiness => assert.throws(() => createServer({}, { readiness }), /Invalid readiness file or pins/);
  let reads = 0;
  for (const key of Object.keys(ref)) {
    const partial = { ...pins };
    delete partial[key];
    invalid(partial);
    invalid(Object.assign(Object.create(ref), partial));
    invalid(Object.defineProperty(partial, key, { value: ref[key] }));
    invalid({ ...pins, get [key]() { reads++; return ref[key]; } });
  }
  for (const key of [file, hash]) {
    const partial = { ...env };
    delete partial[key];
    for (const input of [partial, { [key]: "" }, Object.assign(Object.create(env), partial),
      { ...env, get [key]() { reads++; return env[key]; } }])
      assert.throws(() => createServer({}, { readiness: readinessFromEnvironment(input) }), /Invalid readiness/);
  }
  assert.equal(reads, 0);
  invalid({ ...transfer, ...ref });
  invalid({ ...pins, file: resolve("signed.bin") });
  for (const solReferenceFile of [transfer.file, "other.json", "", resolve("other.bin"), "/tmp/../other.json"])
    invalid({ ...pins, solReferenceFile });
  for (const solReferenceSha256 of ["", "abc", transfer.sha256.toUpperCase(), transfer.sha256 + "\n"])
    invalid({ ...pins, solReferenceSha256 });
});

test("SOL reference fails closed on bad files without exposing reference data", async (t) => {
  const raw = readFileSync(transfer.file, "utf8"), pins = { ...transfer, expectedSolTransfer: order };
  const ref = referenceIn(t, raw);
  const link = ref.solReferenceFile + ".link.json";
  symlinkSync(ref.solReferenceFile, link);
  await rejected(await connect(t, { ...pins, ...ref, solReferenceFile: link }));
  linkSync(ref.solReferenceFile, link + ".hard.json");
  await rejected(await connect(t, { ...pins, ...ref }));
  for (const bytes of [
    "private-invalid-file", raw + " ".repeat(65536), '{"slot":851974,' + raw.slice(1),
    JSON.stringify({ ...JSON.parse(raw), signature: "private-incorrect-label" }),
    JSON.stringify({ ...JSON.parse(raw), meta: undefined }),
  ]) await rejected(await connect(t, { ...pins, ...referenceIn(t, bytes) }));
});

test("compute ceiling replays the pinned file and only the operator can set the limit", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const bytes = readFileSync(transfer.file);
  const pins = {
    ...fileIn(t, bytes, ".json"), expectedFeePayer: transfer.expectedFeePayer,
    wireSha256: sha(parseReadinessRecord(bytes).wire),
  };
  const signed = await result(await connect(t, pins));
  assert.equal(signed.scope, "signed-transaction-only");
  assert.ok(!("reportedComputeWithinLimit" in signed));
  const exactCap = { ...pins, maxComputeUnits: 150 };
  const lowerCap = { ...pins, maxComputeUnits: 149 };
  const good = await connect(t, exactCap);
  const over = await connect(t, lowerCap);
  exactCap.maxComputeUnits = 0;
  lowerCap.maxComputeUnits = 150;
  assert.deepEqual(await result(good), {
    ...signed, scope: "signed-transaction-and-reported-balances",
    balanceReplayVerified: true, reportedComputeWithinLimit: true,
  });
  for (const args of [{ maxComputeUnits: 73820194 }, { reportedComputeWithinLimit: true }]) {
    const reply = await call(over, args);
    assert.equal(reply.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /73820194/);
  }
  await rejected(over);
  const record = JSON.parse(bytes);
  record.meta.computeUnitsConsumed = 149;
  writeFileSync(pins.file, JSON.stringify(record));
  await rejected(good);
  await rejected(over);
  assert.equal(network.mock.callCount(), 0);
});

test("compute ceiling supports the archived Edgenet swap and keeps migration decisions separate", async (t) => {
  const { record, setup } = JSON.parse(readFileSync("examples/solana/edgenet-ml-dsa-swap.json"));
  const check = (value, maxComputeUnits) => {
    const bytes = Buffer.from(JSON.stringify(value));
    const expectedFeePayer = inspectReadiness(parseReadinessRecord(bytes).wire).feePayer;
    return connect(t, { ...fileIn(t, bytes, ".json"), expectedFeePayer, maxComputeUnits });
  };
  const report = await result(await check(record, 255));
  assert.equal(report.reportedComputeWithinLimit, true);
  assert.equal(report.balanceReplayVerified, true);
  assert.ok(!("solTransferMatched" in report));
  await rejected(await check(record, 254));
  // The setup reports compute, but its balance changes are outside supported replay.
  await rejected(await check(setup, Number.MAX_SAFE_INTEGER));

  const archived = JSON.parse(readFileSync("examples/solana/public-payment/transaction.json"));
  const payment = await result(await check(archived, 150));
  assert.equal(payment.reportedComputeWithinLimit, true);
  assert.equal(payment.passesPolicy, false);
  assert.deepEqual(payment.issues, ["payer-not-ml"]);
  assert.equal(payment.executionVerified, false);
  assert.equal(payment.settlementVerified, false);
  assert.equal(payment.currentAuthorityVerified, false);
});

test("compute ceiling requires explicit numeric evidence on a successful replay, including zero", async (t) => {
  const original = JSON.parse(readFileSync(transfer.file));
  const { meta } = original;
  const read = (computeUnitsConsumed, maxComputeUnits, edits = {}) => {
    const raw = JSON.stringify({ ...original, computeUnitsConsumed: 0,
      meta: { ...meta, computeUnitsConsumed, ...edits } });
    return connect(t, {
      ...fileIn(t, raw, ".json"), expectedFeePayer: transfer.expectedFeePayer, maxComputeUnits,
    });
  };
  const zero = await result(await read(0, 0));
  assert.equal(zero.reportedComputeWithinLimit, true);
  assert.deepEqual(await result(await read(20_000, Number.MAX_SAFE_INTEGER)), zero);
  await rejected(await read(20_001, Number.MAX_SAFE_INTEGER));
  await rejected(await read(1, 0));
  for (const units of [undefined, null, "150", false, 1.5, -1, Number.MAX_SAFE_INTEGER + 1])
    await rejected(await read(units, 150));
  await rejected(await read(1, 150, { postBalances: [2005001, 999999, 1] }));
  await rejected(await read(1, 150, {
    err: "AccountNotFound", status: { Err: "AccountNotFound" }, postBalances: [3005000, 0, 1],
  }));
});

test("compute settings require a pinned JSON file and canonical nonnegative operator limits", () => {
  const key = "QAVVI_READINESS_MAX_COMPUTE_UNITS";
  const env = {
    QAVVI_READINESS_FILE: transfer.file, QAVVI_READINESS_SHA256: transfer.sha256,
    QAVVI_READINESS_FEE_PAYER: transfer.expectedFeePayer,
  };
  const badConfig = (readiness) => assert.throws(() => createServer({}, { readiness }), /Invalid readiness/);
  const badEnv = (input) => assert.throws(() => createServer({}, {
    readiness: readinessFromEnvironment(input),
  }), /Invalid readiness/);
  for (const n of [0, 150, Number.MAX_SAFE_INTEGER])
    assert.deepEqual(readinessFromEnvironment({ ...env, [key]: String(n) }), { ...transfer, maxComputeUnits: n });
  badEnv({ [key]: "0" });
  badConfig({ ...transfer, file: resolve("transfer.bin"), maxComputeUnits: 0 });
  for (const maxComputeUnits of [undefined, null, false, "150", -0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    badConfig({ ...transfer, maxComputeUnits });
  for (const value of [null, 150, "", "01", "-0", "-1", "+1", "1.0", "1e2", " 1", "1\n", "9007199254740992"])
    badEnv({ ...env, [key]: value });
  let reads = 0;
  for (const [base, name, value, reject] of [[transfer, "maxComputeUnits", 150, badConfig], [env, key, "150", badEnv]]) {
    reject(Object.assign(Object.create({ [name]: value }), base));
    reject(Object.defineProperty({ ...base }, name, { value }));
    reject({ ...base, get [name]() { reads++; return value; } });
  }
  assert.equal(reads, 0);
});

test("the reported slot window includes both endpoints and requires replay even without a fee ceiling", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const base = { ...transfer, expectedSolTransfer: order };
  const signed = await result(await connect(t, base));
  assert.ok(!("reportedSlotInWindow" in signed));
  const expected = {
    ...signed, scope: "signed-transaction-and-reported-balances",
    balanceReplayVerified: true, reportedSlotInWindow: true,
  };
  for (const paymentSlotWindow of [
    { firstSlot: 1, lastSlot: 851974 },
    { firstSlot: 851974, lastSlot: Number.MAX_SAFE_INTEGER },
    { ...exact },
  ]) {
    const c = await connect(t, { ...base, paymentSlotWindow });
    paymentSlotWindow.firstSlot = 851975;
    assert.deepEqual(await result(c), expected);
  }
  const bounded = { ...budget, paymentSlotWindow: exact };
  assert.deepEqual(await result(await connect(t, bounded)), { ...expected, feeWithinLimit: true });
  await rejected(await connect(t, { ...bounded, maxFeeLamports: "4999" }));
  await rejected(await connect(t, {
    ...base, paymentSlotWindow: exact, expectedSolTransfer: { ...order, lamports: "1" },
  }));
  const pins = { ...base, paymentSlotWindow: { firstSlot: 851975, lastSlot: 851976 } };
  const late = await connect(t, pins);
  pins.paymentSlotWindow.firstSlot = 1;
  for (const args of [{ paymentSlotWindow: exact }, { firstSlot: 1 }, { reportedSlotInWindow: true }]) {
    const reply = await call(late, args);
    assert.equal(reply.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /85197/);
  }
  await rejected(late);
  assert.equal(network.mock.callCount(), 0);
});

test("slot window checks the reported transfer slot even with fresh file approval and identical wire", async (t) => {
  const original = JSON.parse(readFileSync(transfer.file));
  const wireSha256 = sha(parseReadinessRecord(readFileSync(transfer.file)).wire);
  for (const slot of [851973, 851975]) {
    // Synthetic provider metadata must not override the top-level transaction slot.
    const bytes = JSON.stringify({ ...original, slot, context: { slot: 851974 }, reportedSlotInWindow: true });
    const { file, sha256 } = fileIn(t, bytes, ".json");
    const pins = { ...budget, file, sha256, wireSha256 };
    const without = await result(await connect(t, pins));
    assert.equal(without.feeWithinLimit, true);
    assert.ok(!("reportedSlotInWindow" in without));
    await rejected(await connect(t, { ...pins, paymentSlotWindow: exact }));
    await rejected(await connect(t, {
      ...transfer, file, sha256, wireSha256, expectedSolTransfer: order, paymentSlotWindow: exact,
    }));
  }
});

test("slot window pins require plain data properties, ordered safe integers and a JSON order", () => {
  const invalid = (readiness) =>
    assert.throws(() => createServer({}, { readiness }), /Invalid readiness file or pins/);
  invalid({ ...transfer, paymentSlotWindow: exact });
  invalid({ ...budget, file: resolve("transfer.bin"), paymentSlotWindow: exact });
  let reads = 0;
  invalid({ ...budget, get paymentSlotWindow() { reads++; return exact; } });
  invalid(Object.create({ paymentSlotWindow: exact }, Object.getOwnPropertyDescriptors(budget)));
  invalid(Object.defineProperty({ ...budget }, "paymentSlotWindow", { value: exact }));
  for (const paymentSlotWindow of [
    undefined, null, {}, { firstSlot: 1 }, { lastSlot: 1 }, { ...exact, lastSlot: 1 },
    { ...exact, firstSlot: 0 }, { ...exact, firstSlot: 1.5 }, { ...exact, firstSlot: "1" },
    { ...exact, lastSlot: Number.MAX_SAFE_INTEGER + 1 }, { ...exact, [Symbol()]: 1 },
    { ...exact, get lastSlot() { reads++; return 851974; } },
    Object.defineProperty({ ...exact }, "firstSlot", { enumerable: false }),
    Object.assign(Object.create({ firstSlot: 1 }), { lastSlot: 851974 }),
  ]) invalid({ ...budget, paymentSlotWindow });
  const first = "QAVVI_READINESS_FIRST_SLOT", last = "QAVVI_READINESS_LAST_SLOT";
  const env = { [first]: "1", [last]: "851974" };
  for (const value of ["", "001", "-1", "0", "1.0", " 1", "1e5", "9007199254740992", 1]) {
    assert.throws(() => readinessFromEnvironment({ ...env, [first]: value }), /Invalid readiness/);
  }
  assert.throws(() => readinessFromEnvironment({ ...env, get [last]() { reads++; return "1"; } }), /Invalid readiness/);
  assert.equal(reads, 0);
});

test("only the operator can require fee replay and both the limit and file stay pinned", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () => assert.fail("network"));
  const original = JSON.parse(readFileSync(transfer.file));
  original.meta.logMessages = ["private provider text"];
  const pins = {
    ...fileIn(t, JSON.stringify(original), ".json"),
    expectedFeePayer: order.sender, expectedSolTransfer: { ...order }, maxFeeLamports: "5000",
  };
  const signed = await result(await connect(t, { ...transfer, expectedSolTransfer: order }));
  const c = await connect(t, pins);
  const limit = { ...pins, maxFeeLamports: "4999" };
  const over = await connect(t, limit);
  limit.maxFeeLamports = "5000";
  pins.maxFeeLamports = "1";
  pins.expectedSolTransfer.lamports = "2";
  const report = await result(c);
  assert.deepEqual(report, {
    ...signed, scope: "signed-transaction-and-reported-balances",
    balanceReplayVerified: true, feeWithinLimit: true,
  });
  assert.equal(report.passesPolicy, true);
  for (const secret of [pins.sha256, pins.file, ...Object.values(order),
    original.transaction[0], "5000", "1005000", "private provider text"])
    assert.ok(!JSON.stringify(report).includes(secret));
  for (const args of [{ maxFeeLamports: "9000" }, { record: original }]) {
    const reply = await call(over, args);
    assert.equal(reply.isError, true);
    assert.doesNotMatch(JSON.stringify(reply), /private provider text|9000/);
  }
  await rejected(over);
  // Slot metadata alone can change without changing signatures or balance replay.
  writeFileSync(pins.file, JSON.stringify({ ...original, slot: original.slot + 1 }));
  await rejected(c);
  assert.equal(network.mock.callCount(), 0);
});

test("a fresh digest cannot rescue missing, failed or inconsistent fee evidence", async (t) => {
  const original = JSON.parse(readFileSync(transfer.file));
  const { transaction, meta } = original;
  for (const record of [
    { transaction }, { ...original, signature: "wrong-label" },
    { ...original, meta: { ...meta, fee: 4999, postBalances: [2005001, 1000000, 1] } },
    { ...original, meta: { ...meta, postBalances: [2005001, 999999, 1] } },
    { ...original, meta: {
      fee: 5000, err: "AccountNotFound", preBalances: meta.preBalances,
      postBalances: [3005000, 0, 1],
    } },
  ]) {
    const { file, sha256 } = fileIn(t, JSON.stringify(record), ".json");
    await rejected(await connect(t, { ...budget, file, sha256 }));
    await rejected(await connect(t, {
      ...transfer, file, sha256, expectedSolTransfer: order, paymentSlotWindow: { firstSlot: 1, lastSlot: 851974 },
    }));
    await rejected(await connect(t, { ...budget, file, sha256, requireMlDsa44Sender: true }));
  }
  for (const change of [
    { expectedFeePayer: payer.address },
    { expectedSolTransfer: { ...order, lamports: "1000001" } },
  ]) await rejected(await connect(t, { ...budget, ...change }));
});

test("budget startup requires positive decimal lamports, a complete order and JSON", () => {
  const invalid = (readiness) =>
    assert.throws(() => createServer({}, { readiness }), /Invalid readiness file or pins/);
  invalid({ ...transfer, maxFeeLamports: "5000" });
  invalid({ ...budget, file: resolve("examples/solana/edgenet-two-signers.bin") });
  invalid({ ...budget, unknown: true });
  let reads = 0;
  invalid({ ...budget, get maxFeeLamports() { reads++; return "5000"; } });
  invalid(Object.assign(Object.create({ maxFeeLamports: "5000" }),
    transfer, { expectedSolTransfer: order }));
  for (const maxFeeLamports of [
    undefined, null, 5000, "0", "05000", "-1", "5e3", "5000 ", "18446744073709551616",
  ]) invalid({ ...budget, maxFeeLamports });
  assert.equal(reads, 0);
});

test("stdio requires an explicit success marker for the pinned fee budget", async (t) => {
  const reference = referenceIn(t, readFileSync(transfer.file));
  const env = {
    QAVVI_READINESS_FILE: transfer.file,
    QAVVI_READINESS_SHA256: transfer.sha256,
    QAVVI_READINESS_FEE_PAYER: order.sender,
    QAVVI_READINESS_SENDER: order.sender,
    QAVVI_READINESS_RECIPIENT: order.recipient,
    QAVVI_READINESS_LAMPORTS: order.lamports,
    QAVVI_READINESS_MAX_FEE_LAMPORTS: "5000",
  };
  assert.deepEqual(readinessFromEnvironment(env), budget);
  const slots = { QAVVI_READINESS_FIRST_SLOT: "851974", QAVVI_READINESS_LAST_SLOT: "851974" };
  assert.deepEqual(readinessFromEnvironment({ ...env, ...slots }), { ...budget, paymentSlotWindow: exact });
  const args = [resolve("bin/qavvi.mjs"), "mcp"];
  for (const partial of [
    { ...env, QAVVI_READINESS_SOL_REFERENCE_FILE: reference.solReferenceFile },
    { ...env, QAVVI_READINESS_SOL_REFERENCE_SHA256: reference.solReferenceSha256 },
    { QAVVI_READINESS_MAX_COMPUTE_UNITS: "0" },
    { ...env, QAVVI_READINESS_MAX_COMPUTE_UNITS: "" },
    { QAVVI_READINESS_FIRST_SLOT: "" },
    { ...env, QAVVI_READINESS_LAST_SLOT: "851974" },
    { ...env, ...slots, QAVVI_READINESS_FIRST_SLOT: "851975" },
    { QAVVI_READINESS_MAX_FEE_LAMPORTS: "5000" },
    { ...env, QAVVI_READINESS_MAX_FEE_LAMPORTS: "" },
    { ...env, QAVVI_READINESS_REQUIRE_ML_SENDER: "private-invalid-flag" },
    { ...env, QAVVI_READINESS_WIRE_SHA256: "private-invalid-flag" },
  ]) {
    const run = spawnSync(process.execPath, args, { env: partial, encoding: "utf8" });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /Invalid readiness file or pins/);
    assert.doesNotMatch(run.stderr, /private-invalid-flag/);
    for (const pin of Object.values(env)) assert.ok(!run.stderr.includes(pin));
  }
  for (const [limit, compute] of [["5000", "150"], ["4999", "150"], ["5000", "149"]]) {
    const c = client();
    try {
      await c.connect(new StdioClientTransport({
        command: process.execPath, args, env: {
          QAVVI_READINESS_MAX_COMPUTE_UNITS: compute,
          QAVVI_READINESS_SOL_REFERENCE_FILE: reference.solReferenceFile,
          QAVVI_READINESS_SOL_REFERENCE_SHA256: reference.solReferenceSha256,
          ...env, ...slots, QAVVI_READINESS_MAX_FEE_LAMPORTS: limit, QAVVI_READINESS_REQUIRE_ML_SENDER: "true",
          QAVVI_READINESS_WIRE_SHA256: "a6a17fa4d9d63bda00e6512ccaa54d26eb223af19f35819ef81d994c09260920",
        },
      }));
      if (limit === "4999" || compute === "149") await rejected(c);
      else {
        const report = await result(c);
        assert.equal(report.wireDigestChecked, true);
        assert.equal(report.solReferenceMatched, true);
        assert.equal(report.reportedSlotInWindow, true);
        assert.equal(report.reportedComputeWithinLimit, true);
        assert.equal(report.balanceReplayVerified, true);
        assert.equal(report.feeWithinLimit, true);
        assert.equal(report.solSenderScheme, "ML-DSA-44");
        assert.equal(report.requiresMlDsa44Sender, true);
        assert.equal(report.passesPolicy, true);
        assert.equal(report.executionVerified, false);
        assert.equal(report.settlementVerified, false);
        assert.equal(report.currentAuthorityVerified, false);
      }
    } finally {
      await c.close();
    }
  }
});
