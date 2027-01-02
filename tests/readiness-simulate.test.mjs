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
function respond(serve, edit) {
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    const { id, jsonrpc, method, params } = JSON.parse(init.body);
    calls.push({ url, init, method, params });
    const result = await serve(method, params, init.signal);
    if (result instanceof Response) return result;
    const envelope = { id, jsonrpc, result };
    if (edit) return new Response(edit(method, JSON.stringify(envelope)));
    return Response.json(envelope);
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

test("a successful simulation must fit the signed byte budget even without a CU count", async () => {
  const reply = success(null);
  reply.value.loadedAccountsDataSize = 65_537;
  respond((method) => method === "getGenesisHash" ? edgenetGenesis : reply);
  await assert.rejects(benchmarkEdgenet(native, { samples: 1 }), /signed byte limit/);
  reply.value.loadedAccountsDataSize--;
  assert.equal((await benchmarkEdgenet(native, { samples: 1 })).succeeded, 1);
});

test("simulation stops at the first success above the signed compute limit", async () => {
  const progress = [];
  const input = Uint8Array.from(native);
  const calls = respond((method) =>
    method === "getGenesisHash" ? edgenetGenesis : success(20_000 + progress.length),
  );
  await assert.rejects(
    benchmarkEdgenet(input, {
      onProgress(done) {
        progress.push(done);
        input.fill(0);
      },
    }),
    /signed compute limit/,
  );
  assert.deepEqual(progress, [1]);
  assert.equal(calls.length, 4);
  assert.deepEqual(calls[1].params, calls[3].params);
});

test("simulation checks only reported usage on a successful budgeted transaction", async () => {
  for (const [wire, units, err] of [
    [legacy, 20_001, null],
    [native, 20_001, "AccountNotFound"],
    [native, null, null],
    [native, 0, null],
    [Buffer.from(swap.record.transaction[0], "base64"), 200_000, null],
  ]) {
    respond((method) => {
      if (method === "getGenesisHash") return edgenetGenesis;
      const result = success(units);
      result.value.err = err;
      return result;
    });
    const report = await benchmarkEdgenet(wire, { samples: 1 });
    assert.equal(report.succeeded, err === null ? 1 : 0);
    assert.equal(report.attempts[0].computeUnitsConsumed, units);
    assert.equal(report.computeUnitsConsumed.max, err === null ? units : null);
  }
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

const validReply = (method) =>
  method === "getGenesisHash" ? edgenetGenesis : success();
const invalid = { message: "Invalid Edgenet RPC response." };

test("conflicting genesis stops the benchmark before sending a simulation", async () => {
  const calls = respond(validReply, (_, text) =>
    text.replace('"result":', '"res\\u0075lt":"wrong network",$&'),
  );
  await assert.rejects(benchmarkEdgenet(legacy, { samples: 1 }), invalid);
  assert.deepEqual(
    calls.map((c) => c.method),
    ["getGenesisHash"],
  );
});

test("ambiguous or rounded RPC values cannot become successful samples", async () => {
  for (const [match, replacement] of [
    ['"id":', '"\\u0069d":"stale",$&'],
    ['"result":', '"result":null,$&'],
    ['"err":', '"\\u0065rr":"AccountNotFound",$&'],
    ['"unitsConsumed":', '"unitsConsumed":1000,$&'],
    ['"blockhash":', '"blockhash":"",$&'],
    ['"slot":42', "$&.00000000000000001"],
    ['"unitsConsumed":150', "$&.00000000000000001"],
    ['"unitsConsumed":150', '"unitsConsumed":15e1'],
  ]) {
    const original = JSON.stringify({ id: "a", result: success() });
    const changed = original.replace(match, replacement);
    assert.notEqual(changed, original);
    assert.deepEqual(JSON.parse(changed), JSON.parse(original));
    const calls = respond(validReply, (method, text) =>
      method === "simulateTransaction" ? text.replace(match, replacement) : text,
    );
    await assert.rejects(benchmarkEdgenet(legacy, { samples: 1 }), invalid);
    assert.equal(calls.length, 2);
  }
});

test("a malformed second reply stops the run without reporting partial results", async () => {
  const progress = [];
  const calls = respond(validReply, (method, text) =>
    method === "simulateTransaction" && progress.length
      ? text.replace('"err":', '"err":"sensitive payload",$&')
      : text,
  );
  await assert.rejects(
    benchmarkEdgenet(legacy, { onProgress: (n) => progress.push(n) }),
    invalid,
  );
  assert.deepEqual(progress, [1]);
  assert.equal(calls.length, 4);
});

test("instruction failures cannot report a rounded index or program error", async () => {
  for (const detail of ["1e-500,{}", '0,{"Custom":1.00000000000000001}']) {
    respond(validReply, (_, text) =>
      text.replace('"err":null', '"err":{"InstructionError":[' + detail + "]}"),
    );
    await assert.rejects(benchmarkEdgenet(legacy, { samples: 1 }), invalid);
  }
});

test("response limits still allow display fractions, large rent epochs and optional units", async () => {
  for (const units of [null, 0, 150]) {
    respond(
      (method) =>
        method === "getGenesisHash" ? edgenetGenesis : success(units),
      (method, text) =>
        method === "getGenesisHash"
          ? text.padEnd(4096)
          : text
              .replace(
                '"err":',
                '"uiAmount":0.5,"rentEpoch":18446744073709551615,$&',
              )
              .padEnd(65536),
    );
    const report = await benchmarkEdgenet(legacy, { samples: 1 });
    assert.equal(report.succeeded, 1);
    assert.equal(report.computeUnitsConsumed.median, units);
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
