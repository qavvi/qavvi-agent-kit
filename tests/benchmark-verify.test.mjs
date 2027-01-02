import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { verifyBenchmark } from "../examples/solana/benchmark-verify-core.mjs";
import { extractBenchmarkTransfer } from "../src/capsules/benchmark.js";
import { createTransferMessage } from "../src/capsules/transfer.js";

const path = (name) =>
  fileURLToPath(new URL("../examples/solana/" + name, import.meta.url));
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access."),
  );
});

// Reuse an archived signed v2 wire. Both legacy transfers, all execution
// metadata and all timings in this test are synthetic.
function fixture() {
  const archived = JSON.parse(
    readFileSync(path("edgenet-ml-dsa-transfer.json"), "utf8"),
  );
  const { publicKey, secretKey } = ed25519.keygen();
  const senders = { ed25519: bs58.encode(publicKey), mlDsa44: archived.sender };
  const date = (seconds) => new Date(seconds * 1000).toISOString();
  function legacy(recipient, lamports, slot) {
    const message = createTransferMessage({
      sender: senders.ed25519,
      recipient,
      lamports: String(lamports),
      recentBlockhash: bs58.encode(Buffer.alloc(32, slot)),
    });
    const signature = ed25519.sign(message, secretKey);
    return {
      transactionId: bs58.encode(signature),
      wireBase64: Buffer.concat([Buffer.of(1), signature, message]).toString(
        "base64",
      ),
    };
  }
  function record(wire, slot, preBalances, postBalances) {
    return {
      slot,
      version: slot === 30 ? 2 : "legacy",
      transaction: [wire.wireBase64, "base64"],
      meta: {
        err: null,
        status: { Ok: null },
        fee: 5000,
        computeUnitsConsumed: 150,
        preBalances,
        postBalances,
        innerInstructions: null,
        loadedAddresses: { readonly: [], writable: [] },
        preTokenBalances: [],
        postTokenBalances: [],
        rewards: [],
      },
    };
  }
  const split = legacy(archived.sender, 2_005_000, 10);
  const ed = legacy(archived.recipient, 1_000_000, 20);
  secretKey.fill(0);
  const ml = {
    transactionId: archived.transactionId,
    wireBase64: archived.record.transaction[0],
  };
  const attempts = [ed, ml].map((wire, i) => {
    const slot = i ? 30 : 20;
    const scheme = i ? "mlDsa44" : "ed25519";
    return {
      pair: 1,
      order: i + 1,
      scheme,
      sender: senders[scheme],
      recipient: archived.recipient,
      lamports: 1_000_000,
      ...wire,
      wireBytes: i ? 3898 : 215,
      base64Bytes: wire.wireBase64.length,
      messageBytes: i ? 164 : 150,
      signatureBytes: i ? 2420 : 64,
      signMs: 1,
      verifyMs: 2,
      sentAt: date(slot),
      acceptMs: 100,
      processedMs: 200,
      confirmedMs: 200,
      finalizedMs: 400,
      firstStatus: "confirmed",
      observations: [
        { ms: 200, status: "confirmed", slot },
        { ms: 400, status: "finalized", slot },
      ],
      slot,
      feeLamports: 5000,
      computeUnitsConsumed: 150,
      status: "finalized",
      error: null,
      record: record(
        wire,
        slot,
        [2_005_000, i * 1_000_000, 1],
        [1_000_000, (i + 1) * 1_000_000, 1],
      ),
    };
  });
  return {
    schema: "qavvi.edgenet.benchmark.v1",
    network: "edgenet",
    genesisHash: archived.genesisHash,
    rpc: "https://edgenet.solana.com",
    rpcVersion: { "solana-core": "test", "feature-set": 1 },
    startedAt: date(0),
    finishedAt: date(40),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    pairs: 1,
    lamports: 1_000_000,
    pollMs: 150,
    timeoutMs: 60_000,
    minSpacingMs: 1000,
    warmupIterations: 5,
    senders,
    recipient: archived.recipient,
    funding: {
      airdrop: archived.airdrop,
      faucetLamports: 4_015_000,
      transferLamports: 2_005_000,
      transactionId: split.transactionId,
      record: record(split, 10, [4_015_000, 0, 1], [2_005_000, 2_005_000, 1]),
    },
    attempts,
    error: null,
  };
}

test("both signed transfer formats verify offline without asserting finality", async () => {
  const result = await verifyBenchmark(fixture());
  assert.equal(result.verification, "offline-snapshot");
  assert.equal(result.verifiedFundingTransfer, true);
  assert.equal(result.rpcFinalizedFundingTransfer, false);
  assert.equal(result.verifiedTransfers, 2);
  assert.equal(result.rpcFinalizedTransfers, 0);
  assert.equal(result.summary.completePairs, 1);
  assert.equal(result.summary.delta.wireBytes.median, 3898 - 215);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("matching row and metadata cannot overstate a signed native compute limit", async () => {
  const run = fixture();
  const [legacy, native] = run.attempts;
  legacy.computeUnitsConsumed =
    legacy.record.meta.computeUnitsConsumed = 20_001;
  native.computeUnitsConsumed =
    native.record.meta.computeUnitsConsumed = 20_000;
  const { summary } = await verifyBenchmark(run);
  assert.equal(summary.mlDsa44.computeUnitsConsumed.max, 20_000);
  assert.equal(summary.ed25519.computeUnitsConsumed.max, 20_001);

  native.computeUnitsConsumed =
    native.record.meta.computeUnitsConsumed = 20_001;
  await assert.rejects(verifyBenchmark(run, { rpc: true }), /compute/i);
  assert.equal(globalThis.fetch.mock.callCount(), 0);

  native.computeUnitsConsumed = null;
  delete native.record.meta.computeUnitsConsumed;
  assert.equal(Object.hasOwn(Object.prototype, "computeUnitsConsumed"), false);
  Object.defineProperty(Object.prototype, "computeUnitsConsumed", {
    value: 150,
    configurable: true,
    writable: true,
  });
  try {
    assert.equal(
      (await verifyBenchmark(run)).summary.mlDsa44.computeUnitsConsumed.n,
      0,
    );
    delete native.computeUnitsConsumed;
    await assert.rejects(verifyBenchmark(run), /compute/i);
  } finally {
    delete Object.prototype.computeUnitsConsumed;
  }
});

function mockBenchmarkRpc(run) {
  const server = structuredClone([run.funding, ...run.attempts]);
  globalThis.fetch.mock.mockImplementation(async (_, init) => {
    const { id, jsonrpc, method, params } = JSON.parse(init.body);
    const result =
      method === "getGenesisHash"
        ? run.genesisHash
        : server.find((row) => row.transactionId === params[0]).record;
    return Response.json({ id, jsonrpc, result });
  });
  return server;
}

test("archive and RPC records respect the signed byte limit even without compute usage", async () => {
  const run = fixture();
  const [legacy, native] = run.attempts;
  native.computeUnitsConsumed = null;
  delete native.record.meta.computeUnitsConsumed;
  for (const row of [run.funding, legacy])
    row.record.meta.loadedAccountsDataSize = 65_537;
  native.record.meta.loadedAccountsDataSize = 65_537;
  await assert.rejects(verifyBenchmark(run, { rpc: true }), /loaded/i);
  const bytes = Buffer.from(JSON.stringify(run));
  assert.throws(
    () =>
      extractBenchmarkTransfer(bytes, {
        expectedSha256: digest(bytes),
        expectedTransactionId: legacy.transactionId,
      }),
    /loaded/i,
  );
  native.record.meta.loadedAccountsDataSize = 65_536;
  run.funding.record.meta.loadedAccountsDataSize = "1";
  await assert.rejects(verifyBenchmark(run, { rpc: true }), /loaded/i);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  run.funding.record.meta.loadedAccountsDataSize = null;
  const server = mockBenchmarkRpc(run);
  delete native.record.meta.loadedAccountsDataSize;
  const check = () => verifyBenchmark(run, { rpc: true });
  assert.equal((await check()).rpcFinalizedTransfers, 2);
  server[2].record.meta.loadedAccountsDataSize = 65_537;
  await assert.rejects(check(), /loaded/i);
});

for (const [index, name, conflictingBytes] of [
  [0, "funding", 1],
  [1, "Ed25519", 0],
  [2, "ML-DSA-44", 214],
]) {
  test(`RPC stops before counting the ${name} record if loaded bytes differ`, async () => {
    const run = fixture();
    const [legacy, native] = run.attempts;
    run.funding.record.meta.loadedAccountsDataSize = 0;
    legacy.record.meta.loadedAccountsDataSize = 149;
    native.record.meta.loadedAccountsDataSize = 213;
    native.computeUnitsConsumed = null;
    delete native.record.meta.computeUnitsConsumed;
    const server = mockBenchmarkRpc(run);
    const bytes = Buffer.from(JSON.stringify(run));
    const expectedSha256 = digest(bytes);
    const progress = [];
    const check = () =>
      verifyBenchmark(bytes, {
        rpc: true,
        expectedSha256,
        onProgress: (verified) => progress.push(verified),
      });
    const meta = server[index].record.meta;
    meta.loadedAccountsDataSize = conflictingBytes;
    await assert.rejects(check(), /loaded account data sizes differ/i);
    assert.deepEqual(progress, [1, 2, 3].slice(0, index));
    assert.equal(globalThis.fetch.mock.callCount(), index + 2);

    // A provider may leave the count unknown on a later read.
    meta.loadedAccountsDataSize = null;
    assert.equal((await check()).rpcFinalizedTransfers, 2);
    delete meta.loadedAccountsDataSize;
    assert.equal((await check()).rpcFinalizedTransfers, 2);
  });
}

test("benchmark records reject a second error field even alongside a successful status", async () => {
  const run = fixture();
  const server = mockBenchmarkRpc(run);
  const bytes = Buffer.from(JSON.stringify(run));
  const expectedSha256 = digest(bytes);
  for (const error of [null, "provider diagnostic"]) {
    run.funding.record.meta.error = error;
    const changed = Buffer.from(JSON.stringify(run));
    const before = globalThis.fetch.mock.callCount();
    await assert.rejects(
      verifyBenchmark(changed, { expectedSha256: digest(changed), rpc: true }),
      { message: "Invalid transaction metadata." },
    );
    assert.equal(globalThis.fetch.mock.callCount(), before);

    server[2].record.meta.error = error;
    await assert.rejects(verifyBenchmark(bytes, { expectedSha256, rpc: true }), {
      message: "Invalid transaction metadata.",
    });
  }
});

test("benchmark bytes preserve fractional timings but reject ambiguous resource counts", async () => {
  const run = fixture();
  run.attempts[1].signMs = 0.125;
  run.attempts[1].record.meta.loadedAccountsDataSize = 65_536;
  const json = JSON.stringify(run);
  const bytes = Buffer.from(json);
  assert.deepEqual(await verifyBenchmark(bytes), await verifyBenchmark(run));
  const count = '"computeUnitsConsumed":150';
  for (const input of [
    Buffer.from(
      json.replace(
        '"loadedAccountsDataSize":65536',
        '"loadedAccountsDataSize":65536.00000000000001',
      ),
    ),
    Buffer.from(json.replaceAll(count, count + ".000000000000001")),
    Buffer.from(
      json.replaceAll(count, '"computeUnits\\u0043onsumed":20001,' + count),
    ),
    Buffer.from(json.replaceAll(count, '"computeUnitsConsumed":15e1')),
    Buffer.from(
      json.replace('"lamports":1000000', '"lamports":1000000.00000000001'),
    ),
    Buffer.from(
      json.replace('"feeLamports":5000', '"feeLamports":5000.0000000000001'),
    ),
    Buffer.from(json.replace('"order":1', '"order":1.00000000000000001')),
    Buffer.from(
      json.replace('"wireBytes":215', '"wireBytes":215.000000000000001'),
    ),
    Buffer.concat([Buffer.of(0xef, 0xbb, 0xbf), bytes]),
    Buffer.concat([bytes, Buffer.of(0xff)]),
    Buffer.concat([bytes, Buffer.alloc(8 * 1024 * 1024, 32)]),
  ]) {
    await assert.rejects(
      verifyBenchmark(input, { rpc: true }),
      /Invalid benchmark JSON/,
    );
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("an external digest binds unsigned timings and formatting before any RPC", async () => {
  const run = fixture();
  const bytes = Buffer.from(JSON.stringify(run));
  const expectedSha256 = digest(bytes);
  const pooled = Buffer.concat([Buffer.of(1), bytes, Buffer.of(2)]).subarray(
    1,
    -1,
  );
  const pinned = await verifyBenchmark(pooled, { expectedSha256 });
  assert.deepEqual(pinned, {
    ...(await verifyBenchmark(run)),
    archiveSha256: expectedSha256,
  });
  run.attempts[0].signMs += 0.5;
  const edited = Buffer.from(JSON.stringify(run));
  assert.equal((await verifyBenchmark(edited)).verifiedTransfers, 2);
  let progress = 0;
  for (const input of [
    edited,
    Buffer.concat([bytes, Buffer.of(32)]),
    Buffer.of(255),
  ]) {
    await assert.rejects(
      verifyBenchmark(input, {
        expectedSha256,
        rpc: true,
        onProgress: () => progress++,
      }),
      /SHA-256 mismatch/,
    );
  }
  assert.equal(progress, 0);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("pinning requires bounded original bytes and explicit, well-formed options", async () => {
  const run = fixture();
  const bytes = Buffer.from(JSON.stringify(run));
  const expectedSha256 = digest(bytes);
  for (const invalid of [
    undefined,
    null,
    "",
    "A".repeat(64),
    "a".repeat(63),
    expectedSha256 + "\n",
    [expectedSha256],
    0,
  ]) {
    await assert.rejects(
      verifyBenchmark(bytes, { expectedSha256: invalid, rpc: true }),
      /SHA-256/,
    );
  }
  let accessed = false;
  for (const options of [
    { expectedSHA256: expectedSha256 },
    Object.create({ expectedSha256 }),
    {
      get expectedSha256() {
        accessed = true;
        return expectedSha256;
      },
    },
  ])
    await assert.rejects(verifyBenchmark(bytes, options));
  assert.equal(accessed, false);
  const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
  shared.set(bytes);
  const oversized = new Uint8Array(8 * 1024 * 1024 + 1);
  Object.defineProperty(oversized, "byteLength", { value: 1 });
  for (const input of [run, shared, oversized, new Uint8Array()]) {
    await assert.rejects(
      verifyBenchmark(input, { expectedSha256, rpc: true }),
      /bytes/,
    );
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("matching a digest still requires valid JSON and signed transfers", async () => {
  const run = fixture();
  const duplicate = Buffer.from(
    JSON.stringify(run).replace('{"schema"', '{"schema":0,"schema"'),
  );
  await assert.rejects(
    verifyBenchmark(duplicate, {
      expectedSha256: digest(duplicate),
      rpc: true,
    }),
    /Invalid benchmark JSON/,
  );
  damageWire(run.attempts[0], 33);
  const input = Buffer.from(JSON.stringify(run));
  await assert.rejects(
    verifyBenchmark(input, { expectedSha256: digest(input), rpc: true }),
    /Invalid Ed25519 signature/,
  );
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

function damageWire(a, offset) {
  const bytes = Buffer.from(a.wireBase64, "base64");
  bytes[offset] ^= 1;
  a.wireBase64 = bytes.toString("base64");
  if (a.record) a.record.transaction[0] = a.wireBase64;
  if (a.scheme === "ed25519")
    a.transactionId = bs58.encode(bytes.subarray(1, 65));
}

test("edits fail before any RPC, even with matching copies of the changed bytes", async () => {
  const original = fixture();
  for (const alter of [
    (r) => (r.genesisHash = r.recipient),
    (r) => (r.rpc = "https://example.invalid"),
    (r) => r.funding.transferLamports++,
    (r) => (r.funding.transactionId = r.funding.airdrop),
    (r) => r.funding.record.meta.postBalances[1]++,
    (r) => (r.attempts[0].transactionId = r.funding.airdrop),
    (r) => (r.attempts[1].transactionId = "0".repeat(64)),
    (r) => damageWire(r.attempts[0], 1),
    (r) => damageWire(r.attempts[0], 65 + 138),
    (r) => damageWire(r.attempts[1], 152),
    (r) => damageWire(r.attempts[1], 3897),
    (r) => (r.attempts[1].record.transaction[1] = "base58"),
    (r) => r.attempts[1].record.slot++,
    (r) => (r.attempts[0].record.version = 0),
    (r) => (r.attempts[0].record.meta.err = {}),
    (r) => (r.attempts[0].record.meta.status.Err = null),
    (r) => r.attempts[0].record.meta.fee++,
    (r) => r.attempts[0].record.meta.computeUnitsConsumed++,
    (r) => (r.attempts[0].record.meta.innerInstructions = [{}]),
    (r) => r.attempts[1].record.meta.loadedAddresses.readonly.push(r.recipient),
    (r) => r.attempts[1].record.meta.postTokenBalances.push({}),
    (r) => r.attempts[1].record.meta.postBalances[2]++,
    (r) => {
      // Self-consistent delta with the wrong starting recipient balance.
      r.attempts[1].record.meta.preBalances[1]++;
      r.attempts[1].record.meta.postBalances[1]++;
    },
  ]) {
    const run = structuredClone(original);
    alter(run);
    await assert.rejects(
      verifyBenchmark(run, { rpc: true }),
      undefined,
      alter.toString(),
    );
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("benchmark records reject conflicting labels, envelopes and invalid positions", async () => {
  const run = fixture();
  for (const extra of [
    { signature: run.funding.transactionId },
    { transactionId: run.attempts[1].transactionId },
    { result: null },
    { error: null },
    { jsonrpc: "2.0" },
    { transactionIndex: "0" },
    { transactionIndex: -1 },
  ]) {
    const changed = structuredClone(run);
    Object.assign(changed.attempts[0].record, extra);
    const bytes = Buffer.from(JSON.stringify(changed));
    await assert.rejects(
      verifyBenchmark(bytes, { expectedSha256: digest(bytes) }),
    );
  }
  run.funding.record.transactionId = run.attempts[0].transactionId;
  await assert.rejects(verifyBenchmark(run));
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("failed attempts retain signature checks but cannot qualify as finalized", async () => {
  const run = fixture();
  const last = run.attempts[1];
  Object.assign(last, {
    status: "failed",
    error: "Simulation rejected before submission",
    sentAt: null,
    acceptMs: null,
    processedMs: null,
    confirmedMs: null,
    finalizedMs: null,
    firstStatus: null,
    observations: [],
    slot: null,
    feeLamports: null,
    computeUnitsConsumed: null,
  });
  await assert.rejects(verifyBenchmark(run));
  last.record = null;
  const result = await verifyBenchmark(run);
  assert.equal(result.failedAttempts, 1);
  assert.equal(result.verifiedTransfers, 1);
  assert.equal(result.summary.completePairs, 0);
  const bytes = Buffer.from(JSON.stringify(run));
  const selection = {
    expectedSha256: digest(bytes),
    expectedTransactionId: last.transactionId,
  };
  assert.throws(
    () => extractBenchmarkTransfer(bytes, selection),
    /No matching/,
  );
  assert.equal(
    extractBenchmarkTransfer(bytes, {
      ...selection,
      expectedTransactionId: run.attempts[0].transactionId,
    }).verification,
    "offline-snapshot",
  );
  damageWire(last, 2000);
  await assert.rejects(verifyBenchmark(run));
});

test("export verifies every row, excludes funding and requires both pins", () => {
  const run = fixture();
  const bytes = Buffer.from(JSON.stringify(run));
  const expectedTransactionId = run.attempts[0].transactionId;
  const expectedSha256 = digest(bytes);
  const options = { expectedTransactionId, expectedSha256 };
  for (const id of [
    undefined,
    null,
    "",
    "0".repeat(64),
    run.funding.transactionId,
    run.funding.airdrop,
    expectedTransactionId + " ",
  ]) {
    assert.throws(() =>
      extractBenchmarkTransfer(bytes, {
        ...options,
        expectedTransactionId: id,
      }),
    );
  }
  let accessed = false;
  for (const input of [
    { expectedTransactionId },
    { expectedSha256 },
    Object.create(options),
    { ...options, rpc: true },
    { ...options, expectedSha256: undefined },
    {
      expectedSha256,
      get expectedTransactionId() {
        accessed = true;
        return expectedTransactionId;
      },
    },
  ])
    assert.throws(() => extractBenchmarkTransfer(bytes, input));
  assert.equal(accessed, false);
  assert.throws(() => extractBenchmarkTransfer(run, options), /bytes/);
  assert.throws(
    () => extractBenchmarkTransfer(Buffer.of(255), options),
    /SHA-256 mismatch/,
  );
  for (const alter of [
    (r) => r.funding.record.meta.fee++,
    (r) => damageWire(r.attempts[1], 2000),
    (r) => (r.attempts[1].transactionId = expectedTransactionId),
    (r) => (r.attempts[1].record.transactionId = expectedTransactionId),
  ]) {
    const changed = structuredClone(run);
    alter(changed);
    const edited = Buffer.from(JSON.stringify(changed));
    assert.throws(() =>
      extractBenchmarkTransfer(edited, {
        expectedTransactionId,
        expectedSha256: digest(edited),
      }),
    );
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("only bounded record fields can leave the archive", () => {
  const run = fixture();
  const row = run.attempts[1];
  const extract = (json) =>
    extractBenchmarkTransfer(Buffer.from(json), {
      expectedSha256: digest(json),
      expectedTransactionId: row.transactionId,
    });
  row.computeUnitsConsumed = null;
  delete row.record.meta.computeUnitsConsumed;
  row.record.transactionIndex = 0;
  row.record.blockTime = null;
  run.debug = "sentinel";
  const report = extract(JSON.stringify(run));
  const text = new TextDecoder().decode(report.recordBytes);
  assert.doesNotMatch(text, /sentinel|computeUnitsConsumed/);
  assert.deepEqual(JSON.parse(text), row.record);
  for (const alter of [
    (r) => (r.debug = "sentinel"),
    (r) => (r.meta.debug = "sentinel"),
    (r) => (r.meta.logMessages = ["sentinel"]),
    (r) => (r.meta.costUnits = "sentinel"),
    (r) => (r.meta.loadedAccountsDataSize = { text: "sentinel" }),
    (r) => (r.blockTime = "sentinel"),
    (r) => (r.signature = "sentinel"),
  ]) {
    const changed = structuredClone(run);
    alter(changed.attempts[1].record);
    assert.throws(
      () => extract(JSON.stringify(changed)),
      (e) => !e.message.includes("sentinel"),
    );
  }
  const json = JSON.stringify(run);
  for (const token of [
    '"blockTime":150.000000000000001',
    '"blockTime":null,"blockTime":0',
  ]) {
    assert.throws(
      () => extract(json.replace('"blockTime":null', token)),
      /Invalid benchmark JSON/,
    );
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("RPC verification pins Edgenet and compares the funding split and each finalized record", async () => {
  const run = fixture();
  run.attempts[1].record.transactionIndex = 0;
  const server = structuredClone(run);
  const records = [server.funding, ...server.attempts];
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const { id, jsonrpc, method, params } = JSON.parse(init.body);
    calls.push(method);
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      return Response.json({ id, jsonrpc, result: server.genesisHash });
    }
    assert.equal(method, "getTransaction");
    const row = records[calls.length - 2];
    assert.deepEqual(params, [
      row.transactionId,
      {
        encoding: "base64",
        commitment: "finalized",
        maxSupportedTransactionVersion: 2,
      },
    ]);
    return Response.json({ id, jsonrpc, result: row.record });
  });
  const progress = [];
  const report = await verifyBenchmark(run, {
    rpc: true,
    onProgress: (n, total) => progress.push([n, total]),
  });
  assert.deepEqual(progress, [
    [1, 3],
    [2, 3],
    [3, 3],
  ]);
  assert.equal(report.rpcFinalizedFundingTransfer, true);
  assert.equal(report.rpcFinalizedTransfers, 2);
  assert.equal(report.verification, "finalized-rpc");
  calls.length = 0;
  const bytes = new TextEncoder().encode(JSON.stringify(run));
  const expectedSha256 = digest(bytes);
  const pinned = await verifyBenchmark(bytes, {
    expectedSha256,
    rpc: true,
    onProgress: () => bytes.fill(0),
  });
  assert.deepEqual(pinned, { ...report, archiveSha256: expectedSha256 });
  assert.equal(calls.length, 4);
  calls.length = 0;
  server.genesisHash = "wrong";
  await assert.rejects(verifyBenchmark(run, { rpc: true }), /genesis/);
  assert.deepEqual(calls, ["getGenesisHash"]);
  server.genesisHash = run.genesisHash;
  for (const alter of [
    (r) => r.slot++,
    (r) => (r.transactionId = run.funding.transactionId),
    (r) => (r.transactionIndex = 1),
    (r) => delete r.transactionIndex,
    (r) => (r.transactionIndex = null),
    (r) => (r.transactionIndex = "1"),
    (r) => (r.transaction[0] = run.attempts[0].wireBase64),
    (r) => r.meta.preBalances[0]++,
    (r) => r.meta.computeUnitsConsumed++,
    (r) => r.meta.fee++,
    () => (records[2].record = null),
  ]) {
    calls.length = 0;
    records[2].record = structuredClone(run.attempts[1].record);
    alter(records[2].record);
    await assert.rejects(verifyBenchmark(run, { rpc: true }));
    assert.equal(calls.length, 4);
  }
});

test("CLI checks a single independent pin before reading Edgenet", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-pin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "run.json");
  const cli = (...args) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript,globalThis.fetch=()=>process.exit(90)",
        path("benchmark-verify.mjs"),
        file,
        ...args,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
  const json = JSON.stringify(fixture());
  const pin = digest(json);
  writeFileSync(file, json);
  const valid = cli("--sha256", pin);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).archiveSha256, pin);
  writeFileSync(file, json + "\n");
  for (const flags of [
    ["--rpc", "--sha256", pin],
    ["--sha256", pin, "--rpc"],
  ]) {
    const bad = cli(...flags);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /SHA-256 mismatch/);
    assert.ok(!bad.stderr.includes(pin));
  }
  for (const flags of [
    ["--sha256"],
    ["--sha256", "sentinel"],
    ["--sha256", pin, "--sha256", pin],
    ["--rpc", "--rpc"],
    ["--sha256", "--rpc"],
    ["--sha256", pin, "sentinel"],
  ]) {
    const bad = cli(...flags);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, "");
    assert.doesNotMatch(bad.stderr, /sentinel/);
  }
});

test("CLI exports a single new record offline without printing sensitive inputs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-export-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "sentinel.json");
  const saved = join(dir, "sentinel-result.json");
  const run = fixture();
  const row = run.attempts[1];
  const bytes = Buffer.from(JSON.stringify(run));
  writeFileSync(file, bytes);
  const pin = ["--sha256", digest(bytes)];
  const id = ["--transaction-id", row.transactionId];
  const save = ["--save-record", saved];
  function cli(code, ...args) {
    const result = spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript,globalThis.fetch=()=>process.exit(90)",
        path("benchmark-verify.mjs"),
        file,
        ...args,
      ],
      { encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(result.status, code, result.stderr);
    for (const secret of [
      "sentinel",
      row.transactionId,
      row.wireBase64,
      row.sender,
    ])
      assert.ok(!(result.stdout + result.stderr).includes(secret));
    if (code !== 0) assert.equal(result.stdout, "");
    else return JSON.parse(result.stdout);
  }
  cli(2, ...pin, ...save);
  cli(2, ...id, ...save);
  cli(2, ...pin, ...id);
  cli(2, ...pin, ...id, ...save, "--rpc");
  cli(2, ...pin, ...id, ...save, ...save);
  cli(2, ...id, ...id, ...pin, ...save);
  cli(1, ...pin, "--transaction-id", run.funding.transactionId, ...save);
  cli(1, "--sha256", "0".repeat(64), ...id, ...save);
  assert.equal(existsSync(saved), false);
  const report = cli(0, ...save, ...id, ...pin);
  assert.deepEqual(report, {
    verification: "offline-snapshot",
    network: "edgenet",
    archiveSha256: digest(bytes),
    recordSha256: digest(JSON.stringify(row.record)),
    wireSha256: digest(Buffer.from(row.wireBase64, "base64")),
  });
  assert.equal(statSync(saved).mode & 0o077, 0);
  assert.equal(readFileSync(saved, "utf8"), JSON.stringify(row.record));
  writeFileSync(saved, "keep this");
  cli(1, ...pin, ...id, ...save);
  assert.equal(readFileSync(saved, "utf8"), "keep this");
  rmSync(saved);
  symlinkSync(file, saved);
  cli(1, ...pin, ...id, ...save);
  assert.deepEqual(readFileSync(file), bytes);
});

test("CLI verifies local JSON, rejects endpoint overrides and avoids echoing input", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-benchmark-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "run.json");
  const cli = (...args) =>
    spawnSync(process.execPath, [path("benchmark-verify.mjs"), file, ...args], {
      encoding: "utf8",
      timeout: 30_000,
    });
  const json = JSON.stringify(fixture());
  writeFileSync(file, json);
  const valid = cli();
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).verifiedTransfers, 2);
  assert.equal(cli("--rpc", "https://example.invalid").status, 2);
  for (const replacement of [
    '"computeUnitsConsumed":20001,"computeUnitsConsumed":150',
    '"computeUnitsConsumed":150.000000000000001',
  ]) {
    writeFileSync(
      file,
      json.replaceAll('"computeUnitsConsumed":150', replacement),
    );
    const bad = cli();
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
  }
  writeFileSync(file, "never echo this sentinel");
  const invalid = cli();
  assert.equal(invalid.status, 1);
  assert.equal(invalid.stdout, "");
  assert.doesNotMatch(invalid.stderr, /sentinel/);
});
