import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, readdir, rm, writeFile } from "node:fs/promises";
import http, { request } from "node:http";
import { readFileSync } from "node:fs";
import { quoteDstack } from "../src/capsules/dstack.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { capsuleHttpTransport } from "../src/capsules/http.js";
import {
  createSolanaWorker,
  createTransferMessage,
  inspectSolanaTransaction,
  reviewSolanaTransaction,
} from "../src/capsules/solana.js";
import { createWorkerServer } from "../src/capsules/worker-server.js";

const policy = {
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  maxLamports: "1000000",
};
const payload = JSON.stringify({ nonce: "1".repeat(64) });
const token = randomBytes(32).toString("hex");
const headers = {
  "content-type": "application/json",
  authorization: "Bearer " + token,
};

async function listen(t, worker) {
  const server = createWorkerServer(worker, token);
  t.after(() => {
    server.close();
    server.closeAllConnections();
    worker.close?.();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return "http://127.0.0.1:" + server.address().port + "/capsules";
}

test("loopback service completes the encrypted handoff with a test-only quote stub and rejects replay", async (t) => {
  let original;
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    policy,
    attest: async (data) => {
      original = data.slice();
      return Uint8Array.from([42]);
    },
  });
  const url = await listen(t, worker);
  const calls = [];
  const transport = capsuleHttpTransport({
    url,
    fetch: async (address, init) => {
      calls.push([address, init.body]);
      const res = await fetch(address, { ...init, headers });
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.headers.get("access-control-allow-origin"), null);
      return res;
    },
  });
  const input = {
    policy,
    message: createTransferMessage({
      ...policy,
      format: "v0",
      lamports: "1",
      recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4",
    }),
    challenge: randomBytes(32).toString("hex"),
    workerPin: worker.fingerprint,
    async verifyHardware({ quote, reportData }) {
      assert.deepEqual(quote, Uint8Array.from([42]));
      assert.deepEqual(reportData, original);
      return true;
    },
  };
  const proof = await reviewSolanaTransaction({ ...input, transport });
  const checked = await inspectSolanaTransaction({ ...input, ...proof });
  assert.equal(checked.transfer.lamports, "1");
  assert.deepEqual(
    calls.map(([address]) => address),
    [url + "/attest", url + "/review"],
  );
  assert.ok(!JSON.stringify(calls).includes(policy.sender));
  const replay = await fetch(url + "/review", {
    method: "POST",
    headers,
    body: calls[1][1],
  });
  assert.equal(replay.status, 400);
  await assert.rejects(
    reviewSolanaTransaction({
      ...input,
      transport,
      verifyHardware: async () => false,
    }),
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[2][0], url + "/attest");
});

test("server requires one bearer, exact HTTP routes and bounded JSON before dispatch", async (t) => {
  let calls = 0;
  const fail = async () => {
    calls++;
    throw Error("sensitive detail");
  };
  const url = await listen(t, {
    manifest: fail,
    attestedManifest: fail,
    review: fail,
  });
  assert.throws(() => createWorkerServer({}, "broken"));
  const send = (path, changes = {}) =>
    fetch(url + path, { method: "POST", headers, body: payload, ...changes });
  for (const [path, changes, status] of [
    ["/attest", { headers: {} }, 401],
    [
      "/attest",
      { headers: { ...headers, authorization: "Bearer " + "b".repeat(64) } },
      401,
    ],
    ["/review", { headers: {} }, 401],
    ["/attest", { method: "GET", body: undefined }, 405],
    ["/attest?q=1", {}, 404],
    ["/manifest", {}, 404],
    ["/review/", {}, 404],
    ["/quote", {}, 404],
    ["/attest", { body: "x".repeat(97) }, 413],
    ["/review", { body: "x".repeat(16385) }, 413],
    ["/attest", { headers: { ...headers, "content-encoding": "gzip" } }, 415],
    ["/attest", { body: '{"reportData":"arbitrary"}' }, 400],
    ["/attest", { body: '{"nonce":"no"}' }, 400],
  ]) {
    const res = await send(path, changes);
    assert.equal(res.status, status);
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.ok(!(await res.text()).includes(token));
  }
  const duplicate = request(url + "/attest", {
    method: "POST",
    headers: {
      ...headers,
      authorization: [headers.authorization, headers.authorization],
      "content-length": payload.length,
    },
  });
  duplicate.end(payload);
  const [res] = await once(duplicate, "response");
  res.resume();
  assert.equal(res.statusCode, 401);
  assert.equal(calls, 0);
  const refusal = await send("/attest");
  assert.equal(refusal.status, 400);
  assert.ok(!(await refusal.text()).includes("sensitive detail"));
  assert.equal(calls, 1);
});

test("quota and concurrency caps protect quote generation while preserving separate review capacity", async (t) => {
  const ready = Promise.withResolvers();
  const gate = Promise.withResolvers();
  let calls = 0;
  const url = await listen(t, {
    async attestedManifest() {
      if (++calls === 4) ready.resolve();
      await gate.promise;
      return {};
    },
    async review() {
      return {};
    },
  });
  const post = (path = "/attest", body = payload) =>
    fetch(url + path, { method: "POST", body, headers });
  const pending = Array.from({ length: 4 }, () => post());
  try {
    await ready.promise;
    assert.equal((await post()).status, 429);
  } finally {
    gate.resolve();
  }
  for (const res of await Promise.all(pending)) assert.equal(res.status, 200);
  for (let n = 0; n < 4; n++) assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 429);
  assert.equal(calls, 8);
  assert.equal(
    (await post("/review", JSON.stringify({ request: {}, manifest: {} })))
      .status,
    200,
  );
});

test("the executable never creates credentials or listens without trusted measurement evidence", async (t) => {
  const dir = await realpath(
    await mkdtemp(join(tmpdir(), "qavvi-worker-test-")),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pins = Object.fromEntries(
    ["mrTd", "rtMr0", "rtMr1", "rtMr2", "rtMr3"].map((k) => [
      k,
      "f".repeat(96),
    ]),
  );
  for (const [name, data] of [
    ["measurements", pins],
    ["policy", policy],
  ])
    await writeFile(join(dir, name + ".json"), JSON.stringify(data), {
      mode: 0o600,
    });
  for (const mode of ["init", "serve", "software"]) {
    const result = spawnSync(
      process.execPath,
      ["cli/capsule-tdx-worker.mjs", mode],
      {
        encoding: "utf8",
        env: { QAVVI_WORKER_DIR: dir },
        timeout: 10000,
      },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /failed to start/);
    assert.ok(!result.stderr.includes(dir));
    assert.ok(!result.stderr.includes(policy.sender));
    assert.deepEqual((await readdir(dir)).sort(), [
      "measurements.json",
      "policy.json",
    ]);
  }
});

test(
  "Dstack requests raw 64-byte binding from the fixed local socket and fails closed on agent errors",
  { skip: process.platform === "win32" },
  async (t) => {
    const fixture = JSON.parse(
      readFileSync(new URL("./fixtures/capsule-tdx.json", import.meta.url)),
    );
    const quote = Buffer.from(fixture.quote, "base64");
    const hex = quote.toString("hex");
    const expected = Buffer.from(
      "9a9d48e7f6799642d3d1b34e1e5e1742d4bb02dd6ddd551862c1211d35c304f9eca3efdbb481601c163cf52493d6e44aed55d51ec39b7e518fadb92c2b523f20",
      "hex",
    );
    // Route only this test to a private local socket. The CLI has no alternate
    // socket parameter or development mode.
    const dir = await mkdtemp("/tmp/qavvi-dstack-");
    const socketPath = join(dir, "agent.sock");
    const seen = [];
    let status = 200,
      reply = JSON.stringify({
        quote: hex,
        event_log: "opaque",
        report_data: expected.toString("hex"),
      });
    const server = http.createServer(async (req, res) => {
      let data = "";
      for await (const chunk of req) data += chunk.toString();
      seen.push([req.method, req.url, JSON.parse(data)]);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(reply);
    });
    t.after(async () => {
      server.close();
      server.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    });
    server.listen(socketPath);
    await once(server, "listening");
    const mock = t.mock.method(http, "request", (opts, cb) => {
      assert.equal(opts.socketPath, "/var/run/dstack.sock");
      return request({ ...opts, socketPath }, cb);
    });
    for (const bad of [new Uint8Array(63), new Uint8Array(65), "abc"])
      await assert.rejects(quoteDstack(bad), /64 bytes/);
    assert.equal(mock.mock.callCount(), 0);
    const input = Buffer.from(expected);
    const result = quoteDstack(input);
    input.fill(0);
    assert.deepEqual(await result, quote);
    assert.deepEqual(seen, [
      ["POST", "/GetQuote", { report_data: expected.toString("hex") }],
    ]);
    const error = /matching Intel TDX quote/;
    reply = JSON.stringify({ quote: hex + "00".repeat(70) });
    assert.deepEqual(await quoteDstack(expected), quote);
    reply = JSON.stringify({ quote: hex });
    await assert.rejects(quoteDstack(input), error);
    status = 302;
    await assert.rejects(quoteDstack(expected), error);
    status = 200;
    for (const bad of [
      { quote: hex, error: "internal info" },
      { quote: hex, report_data: "00".repeat(64) },
      { quote: hex + "01" },
      { quote: hex + "f" },
      { quote: "bogus" },
      { quote: "a".repeat(32770) },
      { quote: hex, event_log: "x".repeat(1024 * 1024) },
    ]) {
      reply = JSON.stringify(bad);
      await assert.rejects(quoteDstack(expected), error);
    }
    reply = "not JSON";
    await assert.rejects(quoteDstack(expected), error);
    server.close();
    await assert.rejects(quoteDstack(expected), error);
  },
);
