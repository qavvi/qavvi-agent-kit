import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  buildEdgenetTransfer,
  edgenetGenesis,
} from "../src/capsules/edgenet.js";
import { createTransferMessage } from "../src/capsules/transfer.js";
import { benchmarkEdgenet } from "../src/capsules/readiness-simulate.js";

const load = (file) =>
  JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));
const archive = load("../benchmarks/edgenet-001.json");
const swap = load("../examples/solana/edgenet-ml-dsa-swap.json");
const legacy = Buffer.from(archive.attempts[0].wireBase64, "base64");
const native = Buffer.from(archive.attempts[1].wireBase64, "base64");
const replacementBlockhash = {
  blockhash: archive.recipient,
  lastValidBlockHeight: 200,
};
const success = (unitsConsumed = 150) => ({
  context: { slot: 42 },
  value: {
    err: null,
    replacementBlockhash,
    unitsConsumed,
    logs: ["sensitive payload"],
  },
});
beforeEach((t) => {
  t.mock.method(globalThis, "fetch", async () =>
    assert.fail("Unexpected network request"),
  );
});
function respond(serve) {
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    const { id, jsonrpc, method, params } = JSON.parse(init.body);
    calls.push({ url, init, method, params });
    const result = await serve(method, params, init.signal);
    return result instanceof Response
      ? result
      : Response.json({ id, jsonrpc, result });
  });
  return calls;
}
function localWires() {
  const { publicKey, secretKey } = ed25519.keygen();
  try {
    const terms = {
      sender: bs58.encode(publicKey),
      recipient: archive.recipient,
      lamports: "123",
    };
    const blockhash = archive.senders.ed25519;
    const message = createTransferMessage({
      ...terms,
      recentBlockhash: blockhash,
      format: "v0",
    });
    const typed = buildEdgenetTransfer({ ...terms, blockhash });
    return [
      Buffer.concat([Buffer.of(1), ed25519.sign(message, secretKey), message]),
      Buffer.concat([typed, Buffer.of(0), ed25519.sign(typed, secretKey)]),
    ];
  } finally {
    secretKey.fill(0);
  }
}

test("only the pinned simulation endpoint receives a copy with every transaction signature removed", async () => {
  const [v0, typedEd] = localWires();
  for (const [wire, ranges] of [
    [legacy, [[1, 65]]],
    [v0, [[1, 65]]],
    [typedEd, [[165, 229]]],
    [native, [[1478, 3898]]],
    [Buffer.from(swap.setup.transaction[0], "base64"), [[1, 129]]],
    [
      Buffer.from(swap.record.transaction[0], "base64"),
      [
        [1624, 4044],
        [5358, 7778],
      ],
    ],
  ]) {
    const calls = respond((method) =>
      method === "getGenesisHash" ? edgenetGenesis : success(),
    );
    const original = Buffer.from(wire);
    const report = await benchmarkEdgenet(wire, { samples: 1 });
    assert.deepEqual(wire, original);
    assert.equal(report.succeeded, 1);
    assert.equal(report.transactionSignaturesRedacted, true);
    assert.deepEqual(
      calls.map((c) => c.method),
      ["getGenesisHash", "simulateTransaction"],
    );
    for (const { url, init } of calls) {
      assert.equal(url, "https://edgenet.solana.com");
      assert.equal(init.method, "POST");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "omit");
      assert.equal(init.cache, "no-store");
      assert.equal(init.referrerPolicy, "no-referrer");
    }
    for (const [from, to] of ranges) original.fill(0, from, to);
    assert.deepEqual(calls[0].params, []);
    assert.deepEqual(calls[1].params, [
      original.toString("base64"),
      {
        encoding: "base64",
        commitment: "confirmed",
        replaceRecentBlockhash: true,
        sigVerify: false,
      },
    ]);
    assert.doesNotMatch(JSON.stringify(report), /sensitive payload/);
    assert.ok(!JSON.stringify(report).includes(archive.recipient));
  }
});

test("validates inputs and every signature before any network request", async () => {
  for (const options of [
    { samples: 0 },
    { samples: 11 },
    { samples: 1.5 },
    { samples: "3" },
    { rpc: "https://invalid.example" },
    { signal: {} },
    { onProgress: true },
  ])
    await assert.rejects(benchmarkEdgenet(legacy, options));
  for (const bad of [
    new Uint8Array(8193),
    null,
    legacy.slice(0, 80),
    legacy.with(5, legacy[5] ^ 1),
    native.with(-1, native.at(-1) ^ 1),
    Buffer.from(swap.record.transaction[0], "base64").fill(0, 5358),
  ]) {
    await assert.rejects(benchmarkEdgenet(bad));
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("default three samples record local latency and failed execution without mixing successful distributions", async () => {
  const progress = [];
  let sample = 0;
  const input = Uint8Array.from(native);
  const calls = respond((method) => {
    if (method === "getGenesisHash") return edgenetGenesis;
    const result = success(100 * ++sample);
    if (sample === 2)
      result.value.err = { InstructionError: [0, { Custom: 1 }] };
    return result;
  });
  const report = await benchmarkEdgenet(input, {
    onProgress(done, total) {
      progress.push([done, total]);
      input.fill(0);
    },
  });
  assert.deepEqual(progress, [
    [1, 3],
    [2, 3],
    [3, 3],
  ]);
  assert.equal(calls.length, 6);
  assert.deepEqual(calls[1].params, calls[5].params);
  assert.equal(report.source, "edgenet-simulation");
  assert.equal(report.failed, 1);
  assert.equal(report.succeeded, 2);
  assert.equal(report.attempts[1].computeUnitsConsumed, 200);
  assert.match(
    report.attempts[1].error,
    /Instruction 0 failed with program error 1/,
  );
  assert.ok(report.attempts.every((a) => a.latencyMs >= 0 && a.slot === 42));
  assert.equal(report.latencyMs.n, 2);
  assert.deepEqual(report.computeUnitsConsumed, {
    n: 2,
    median: 200,
    p95: 300,
    min: 100,
    max: 300,
  });
});

test("rejects a changed network, mismatched response ID or malformed success", async () => {
  let checks = 0;
  const calls = respond((method) =>
    method === "getGenesisHash"
      ? ++checks === 1
        ? edgenetGenesis
        : "other genesis"
      : success(),
  );
  await assert.rejects(benchmarkEdgenet(legacy, { samples: 2 }), /genesis/);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getGenesisHash", "simulateTransaction", "getGenesisHash"],
  );
  for (const bad of [
    Response.json({ jsonrpc: "2.0", id: "stale", result: success() }),
    new Response("sensitive payload"),
    success(-1),
    { ...success(), value: { err: null } },
  ]) {
    respond((method) => (method === "getGenesisHash" ? edgenetGenesis : bad));
    await assert.rejects(
      benchmarkEdgenet(legacy, { samples: 1 }),
      /Invalid Edgenet|Missing Edgenet/,
    );
  }
});

test("network, provider and oversized-response failures never retry or include upstream messages", async () => {
  for (const fail of [
    () => {
      throw Error("sensitive payload");
    },
    () => new Response("sensitive payload", { status: 503 }),
    () => new Response("sensitive payload".repeat(4200)),
    () => ({ ...success(), value: { err: "sensitive payload" } }),
  ]) {
    const calls = respond((method) =>
      method === "getGenesisHash" ? edgenetGenesis : fail(),
    );
    const report = await benchmarkEdgenet(legacy, { samples: 1 });
    assert.equal(calls.length, 2);
    assert.equal(report.failed, 1);
    assert.equal(report.latencyMs.median, null);
    assert.equal(report.computeUnitsConsumed.n, 0);
    assert.doesNotMatch(JSON.stringify(report), /sensitive payload/);
  }
});

test("cancellation stops before upload, during fetch or between samples", async () => {
  const before = AbortSignal.abort("sensitive payload");
  await assert.rejects(benchmarkEdgenet(native, { signal: before }), {
    name: "AbortError",
  });
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const during = new AbortController();
  const calls = respond((method, params, signal) => {
    if (method === "getGenesisHash") return edgenetGenesis;
    during.abort("sensitive payload");
    signal.throwIfAborted();
  });
  await assert.rejects(benchmarkEdgenet(legacy, { signal: during.signal }), {
    name: "AbortError",
  });
  assert.equal(calls.length, 2);
  const between = new AbortController();
  const later = respond((method) =>
    method === "getGenesisHash" ? edgenetGenesis : success(),
  );
  await assert.rejects(
    benchmarkEdgenet(native, {
      signal: between.signal,
      onProgress() {
        setTimeout(() => between.abort(), 5);
      },
    }),
    { name: "AbortError" },
  );
  assert.equal(later.length, 2);
});
