import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import http, { request } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import test from "node:test";
import {
  createDstackServer,
  createEnrollmentServer,
} from "../src/capsules/worker-server.js";

const bearer = randomBytes(32).toString("hex");
const digest = createHash("sha256").update(bearer).digest("hex");

async function serve(t, server) {
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return (route, data, auth = bearer) =>
    fetch("http://127.0.0.1:" + server.address().port + "/capsules/" + route, {
      method: "POST",
      headers: {
        authorization: "Bearer " + auth,
        "content-type": "application/json",
      },
      body: JSON.stringify(data),
    });
}

test("enrollment cannot open or attest a review and requires the bearer, not its digest", async (t) => {
  assert.throws(() => createEnrollmentServer("invalid"));
  const post = await serve(t, createEnrollmentServer(digest));
  const nonce = randomBytes(64).toString("hex");
  assert.equal((await post("enroll", { nonce }, digest)).status, 401);
  assert.equal((await post("attest", { nonce })).status, 404);
  assert.equal((await post("review", {})).status, 404);
  assert.equal((await post("manifest", {})).status, 404);
  for (const bad of [
    { report_data: nonce },
    { nonce: nonce.slice(2) },
    { nonce: "g".repeat(128) },
    { nonce, extra: 1 },
  ])
    assert.equal((await post("enroll", bad)).status, 400);
  assert.equal((await post("enroll", { nonce: nonce.repeat(2) })).status, 413);
});

test(
  "enrollment separates its REPORTDATA domain and rejects missing evidence",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const dir = await mkdtemp("/tmp/qavvi-enrollment-");
    const socketPath = dir + "/agent.sock";
    const seen = [];
    const server = http.createServer(async (req, res) => {
      let data = "";
      for await (const chunk of req) data += chunk.toString();
      seen.push([req.url, JSON.parse(data)]);
      res.end(JSON.stringify({ error: "private error" }));
    });
    t.after(async () => {
      server.close();
      server.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    });
    server.listen(socketPath);
    await once(server, "listening");
    t.mock.method(http, "request", (options, callback) => {
      assert.equal(options.socketPath, "/var/run/dstack.sock");
      return request({ ...options, socketPath }, callback);
    });
    const post = await serve(t, createEnrollmentServer(digest));
    const nonce = randomBytes(64);
    const result = await post("enroll", { nonce: nonce.toString("hex") });
    assert.equal(result.status, 400);
    assert.equal(result.headers.get("cache-control"), "no-store");
    assert.ok(!(await result.text()).includes("private error"));
    const expected = createHash("sha512")
      .update("qavvi/capsule-dstack-enroll-v1\0")
      .update(nonce)
      .digest("hex");
    assert.deepEqual(seen, [["/GetQuote", { report_data: expected }]]);
  },
);

test("review mode has no enrollment endpoint and binds its 24 KiB budget to wallet reviews", async (t) => {
  let calls = 0;
  const worker = {
    review: async () => {
      calls++;
      return {};
    },
  };
  const post = await serve(t, createDstackServer(worker, digest));
  const envelope = {
    manifest: { model: "qavvi/solana-tdx-wallet-v1" },
    request: { ciphertext: "A".repeat(18 * 1024) },
  };
  assert.equal((await post("enroll", {})).status, 404);
  assert.equal((await post("review", envelope, digest)).status, 401);
  assert.equal((await post("review", envelope)).status, 200);
  assert.equal(
    (await post("review", { ...envelope, manifest: {} })).status,
    400,
  );
  envelope.request.ciphertext = "A".repeat(24 * 1024);
  assert.equal((await post("review", envelope)).status, 413);
  assert.equal(calls, 1);
});

test("guest startup fails closed on incomplete settings without disclosing secrets", () => {
  for (const pins of [
    "",
    "unconfigured ",
    Buffer.from("{}").toString("base64"),
  ]) {
    const run = spawnSync(process.execPath, ["cli/capsule-dstack.mjs"], {
      env: { QAVVI_TDX_MEASUREMENTS: pins, QAVVI_TDX_BEARER_HASH: digest },
      timeout: 10000,
      encoding: "utf8",
    });
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.match(run.stderr, /refused startup/);
    assert.ok(!run.stderr.includes(digest));
  }
});
