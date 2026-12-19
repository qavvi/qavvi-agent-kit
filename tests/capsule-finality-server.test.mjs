import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { test } from "node:test";
import {
  createFinalityObserver,
  SIMD_0772,
  verifyFinalityBundle,
} from "qavvi-agent-kit/solana/finality";
import { startFinalityServer } from "../src/capsules/finality-server.js";

function read(name) {
  return JSON.parse(
    readFileSync(
      new URL(
        "../examples/solana/finality-demo/" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}
const trust = read("trust");
const { epochs, proofs } = read("bundle");
const [first, later, gap] = proofs;
const target = read("target");
const statusPath = "/v1/finality/status";
const route = ({ slot, blockId }) =>
  "/v1/finality/blocks/" + slot + "/" + blockId;
const targetPath = route(target);
const feed = (observer, chunks) =>
  chunks.forEach((c) => observer.push(Buffer.from(c, "base64")));

async function setup(t, observer = createFinalityObserver(trust, epochs)) {
  const token = randomBytes(32).toString("hex");
  const server = await startFinalityServer({ observer, token });
  t.after(() => server.close());
  const auth = "Bearer " + token;
  // Use literal path and header arrays to exercise the real Node HTTP parser.
  function get(path, headers = {}, method = "GET", body) {
    return new Promise((resolve, reject) => {
      const req = request(
        server.baseURL,
        {
          agent: false,
          path,
          method,
          timeout: 4000,
          headers: { authorization: auth, ...headers },
        },
        (res) => {
          let json = "";
          res.setEncoding("utf8");
          res.on("data", (d) => {
            json += d;
          });
          res.on("error", reject);
          res.on("end", () => {
            try {
              assert.equal(res.headers["cache-control"], "no-store");
              assert.equal(res.headers["x-content-type-options"], "nosniff");
              assert.equal(
                res.headers["access-control-allow-origin"],
                undefined,
              );
              assert.equal(json.includes(token), false);
              resolve({ status: res.statusCode, body: JSON.parse(json) });
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.on("error", reject);
      req.on("timeout", () => req.destroy(Error("Request timed out.")));
      req.end(body);
    });
  }
  return { server, observer, get, auth };
}

test("a local consumer can independently verify an exact target only after epoch continuity", async (t) => {
  const { server, observer, get } = await setup(t);
  assert.match(server.baseURL, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.deepEqual(await get(targetPath), {
    status: 404,
    body: { error: "unseen" },
  });
  feed(observer, first.chunks);
  feed(observer, later.chunks.slice(0, 3));
  assert.deepEqual(await get(targetPath), {
    status: 409,
    body: { error: "collecting" },
  });
  feed(observer, later.chunks.slice(3));
  assert.deepEqual(await get(targetPath), {
    status: 409,
    body: { error: "waiting-for-epoch" },
  });
  const status = await get(statusPath);
  assert.equal(status.status, 200);
  assert.deepEqual(status.body, {
    ...observer.status(),
    proposal: "SIMD-0772",
    revision: SIMD_0772.revision,
    draft: true,
    scope: "block-only",
    networkActivationVerified: false,
    transactionInclusionVerified: false,
  });
  assert.equal(status.body.missingEpoch, "11");
  assert.equal(status.body.lastVerified.slot, "1050");
  assert.equal((await get(route(first))).status, 200);
  feed(observer, gap.chunks);
  const reply = await get(targetPath);
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body, observer.exportBundle(target));
  assert.deepEqual(
    verifyFinalityBundle(reply.body, trust, target),
    observer.verifyBlock(target),
  );
  assert.throws(() =>
    verifyFinalityBundle(reply.body, { ...trust, shredVersion: 0 }, target),
  );
  assert.deepEqual(await get(route({ ...target, blockId: first.blockId })), {
    status: 409,
    body: { error: "different-block" },
  });
  const before = observer.checkpoint();
  await server.close();
  await server.close();
  assert.deepEqual(observer.checkpoint(), before);
});

test("exact host, one bearer and no browser Origin are required on both routes", async (t) => {
  const { get, auth, server } = await setup(t);
  const host = new URL(server.baseURL).host;
  const wrong = "Bearer " + randomBytes(32).toString("hex");
  for (const path of [statusPath, targetPath]) {
    for (const authorization of ["", auth.slice(0, -1), wrong, [auth, wrong]]) {
      assert.deepEqual(await get(path, { authorization }), {
        status: 401,
        body: { error: "refused" },
      });
    }
    for (const headers of [
      { host: "localhost:" + new URL(server.baseURL).port },
      { host: "remote.invalid", "x-forwarded-host": host },
      { origin: "null" },
      { origin: server.baseURL },
      { origin: "https://remote.invalid" },
    ])
      assert.equal((await get(path, headers)).status, 403);
  }
});

test("the reader exposes no mutation, body, filesystem or ambiguous target paths", async (t) => {
  const { get, observer } = await setup(t);
  const saved = observer.checkpoint();
  assert.equal((await get(statusPath, {}, "POST")).status, 405);
  assert.equal((await get(targetPath, {}, "OPTIONS")).status, 405);
  assert.equal(
    (await get(statusPath, { "content-length": 1 }, "GET", "x")).status,
    400,
  );
  for (const slot of ["-1", "01250", "12.50", "18446744073709551616", "%31"]) {
    assert.equal((await get(route({ ...target, slot }))).status, 400);
  }
  for (const blockId of [
    "0".repeat(32),
    target.blockId + "?a=1",
    "%2F",
    "1".repeat(32),
  ]) {
    assert.equal((await get(route({ ...target, blockId }))).status, 400);
  }
  for (const path of [
    "/",
    statusPath + "?test",
    targetPath + "/",
    "/v1/finality/checkpoint",
    "/../trust.json",
    "http://remote.invalid" + targetPath,
  ]) {
    assert.equal((await get(path)).status, 404);
  }
  assert.deepEqual(observer.checkpoint(), saved);
});

test("observer failures, unexpected states and oversized evidence never return a proof", async (t) => {
  const observer = createFinalityObserver(trust, epochs);
  for (const p of proofs) feed(observer, p.chunks);
  const error = () => {
    throw Error("private details must stay local");
  };
  const adapter = { ...observer };
  const { get } = await setup(t, adapter);
  assert.equal((await get(targetPath)).status, 200);
  adapter.exportBundle = () => ({ ...observer.exportBundle(target), trust });
  assert.equal((await get(targetPath)).status, 503);
  adapter.exportBundle = () => ({
    ...observer.exportBundle(target),
    epochs: Array(10).fill({
      validators: Array(4096).fill(epochs[0].validators[0]),
    }),
  });
  assert.equal((await get(targetPath)).status, 413);
  adapter.exportBundle = error;
  assert.deepEqual(await get(targetPath), {
    status: 503,
    body: { error: "unavailable" },
  });
  adapter.status = error;
  adapter.inspectBlock = error;
  for (const path of [targetPath, statusPath])
    assert.deepEqual(await get(path), {
      status: 503,
      body: { error: "unavailable" },
    });
  adapter.inspectBlock = () => ({ state: "unknown" });
  adapter.exportBundle = observer.exportBundle;
  assert.equal((await get(targetPath)).status, 503);
});

test("bad configuration fails before listening and port collisions reject", async (t) => {
  const { server, observer } = await setup(t);
  const token = randomBytes(32).toString("hex");
  for (const invalid of [
    undefined,
    "",
    123,
    "f".repeat(63),
    "F".repeat(64),
    "x".repeat(64),
  ])
    await assert.rejects(
      startFinalityServer({ observer, token: invalid }),
      /bearer/,
    );
  for (const port of [null, "0", 1.5, -1, 65536])
    await assert.rejects(
      startFinalityServer({ observer, token, port }),
      /port/,
    );
  await assert.rejects(
    startFinalityServer({ observer: {}, token }),
    /observer/,
  );
  await assert.rejects(
    startFinalityServer({
      observer,
      token,
      port: Number(new URL(server.baseURL).port),
    }),
    { code: "EADDRINUSE" },
  );
});
