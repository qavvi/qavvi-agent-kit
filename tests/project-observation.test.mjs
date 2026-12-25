import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { observeProjectLaunch } from "../examples/solana/project-observation.mjs";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import {
  compareProjectLaunchObservation,
  verifyProjectHistory,
} from "../src/project-history.mjs";

const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"),
  );
const launch = fixture("project-launch");
const registration = fixture("project-history");
const { signature, execution } = launch.rows[0].proof;
const pins = { expectedMint: launch.mint };
const endpoint = "https://api.mainnet-beta.solana.com";
const failure = {
  message: "Could not corroborate the project launch with the public RPC.",
};
const reply = (id, result) => Response.json({ jsonrpc: "2.0", id, result });

beforeEach((t) => {
  const blocked = t.mock.method(globalThis, "fetch", () => {
    throw Error("Unexpected fetch");
  });
  t.after(() => assert.equal(blocked.mock.callCount(), 0));
});

function reader(calls, transaction = execution) {
  return async (url, init) => {
    const request = JSON.parse(init.body);
    calls.push({ url, init, request });
    return reply(
      request.id,
      request.method === "getGenesisHash" ? mainnetGenesis : transaction,
    );
  };
}

test("a public launch observation sends only the two fixed reads and agrees with offline comparison", async () => {
  const calls = [];
  const result = await observeProjectLaunch(launch, pins, {
    endpoint,
    fetchImpl: reader(calls),
  });
  assert.deepEqual(
    result,
    compareProjectLaunchObservation(launch, pins, {
      genesisHash: mainnetGenesis,
      transaction: execution,
    }),
  );
  assert.equal(result.transactionMatched, true);
  assert.equal(result.consensusVerified, false);
  assert.equal(calls.length, 2);
  const [first, second] = calls.map(({ request }) => request.id);
  assert.notEqual(first, second);
  assert.deepEqual(
    calls.map(({ request }) => request),
    [
      { jsonrpc: "2.0", id: first, method: "getGenesisHash", params: [] },
      {
        jsonrpc: "2.0",
        id: second,
        method: "getTransaction",
        params: [
          signature,
          {
            commitment: "finalized",
            encoding: "base64",
            maxSupportedTransactionVersion: 0,
          },
        ],
      },
    ],
  );
  for (const { url, init } of calls) {
    assert.equal(url, endpoint);
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal instanceof AbortSignal);
  }
});

test("no requests for registrations, wrong pins, invalid, shorter or divergent histories", async () => {
  const calls = [];
  const transport = { endpoint, fetchImpl: reader(calls) };
  const { checkpoint } = verifyProjectHistory(launch, pins);
  const otherHash = "a".repeat(64);
  for (const [data, options] of [
    [registration, { expectedMint: registration.mint }],
    [launch, { expectedMint: registration.mint }],
    [{ ...launch, rows: [] }, pins],
    [
      launch,
      {
        ...pins,
        checkpoint: { ...checkpoint, sequence: 1, headHash: otherHash },
      },
    ],
    [
      launch,
      {
        ...pins,
        checkpoint: {
          ...checkpoint,
          firstHash: otherHash,
          headHash: otherHash,
        },
      },
    ],
  ])
    await assert.rejects(
      observeProjectLaunch(data, options, transport),
      failure,
    );
  assert.equal(calls.length, 0);
});

test("only the explicit anonymous public origin can receive the signature", async () => {
  const calls = [];
  for (const destination of [
    undefined,
    "http://api.mainnet-beta.solana.com",
    "https://127.0.0.1",
    "https://private@api.mainnet-beta.solana.com",
    endpoint + ".example",
    endpoint + "/?key=private",
    endpoint + "#private",
    launch.rows[0].record.payload.website,
  ]) {
    await assert.rejects(
      observeProjectLaunch(launch, pins, {
        endpoint: destination,
        fetchImpl: reader(calls),
      }),
      failure,
    );
  }
  assert.equal(calls.length, 0);
});

test("bad genesis responses fail before sending a signature and never echo errors", async () => {
  for (const respond of [
    () => {
      throw Error("private transport error");
    },
    () => Response.redirect("https://private.example"),
    () => new Response("private error", { status: 503 }),
    () =>
      new Response(new Uint8Array([0xff]), {
        headers: { "content-type": "application/json" },
      }),
    (id) => Response.json({ jsonrpc: "1.0", id, result: mainnetGenesis }),
    () => reply("wrong-id", mainnetGenesis),
    (id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        error: "private",
        result: mainnetGenesis,
      }),
    (id) => Response.json({ jsonrpc: "2.0", id }),
    (id) => reply(id, "wrong-cluster"),
    (id) => reply(id, mainnetGenesis + " ".repeat(4096)),
  ]) {
    let requests = 0;
    const fetchImpl = async (_, init) => {
      requests++;
      return respond(JSON.parse(init.body).id);
    };
    await assert.rejects(
      observeProjectLaunch(launch, pins, { endpoint, fetchImpl }),
      failure,
    );
    assert.equal(requests, 1);
  }
});

test("missing, inconsistent and oversized transaction results stop without a retry", async () => {
  for (const transaction of [
    null,
    { ...execution, slot: execution.slot + 1 },
    { ...execution, transaction: ["invalid", "base64"] },
    { ...execution, logs: "X".repeat(128 * 1024) },
  ]) {
    const calls = [];
    await assert.rejects(
      observeProjectLaunch(launch, pins, {
        endpoint,
        fetchImpl: reader(calls, transaction),
      }),
      failure,
    );
    assert.equal(calls.length, 2);
  }
});

test("the checked history must remain the same while awaiting RPC data", async () => {
  const options = { ...pins };
  const pending = observeProjectLaunch(launch, options, {
    endpoint,
    fetchImpl: reader([]),
  });
  options.expectedCreator = launch.rows[0].record.payload.wallet;
  await assert.rejects(pending, failure);
});

test("a stalled transport that ignores cancellation still times out", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let signal;
  const fetchImpl = (_, init) => {
    signal = init.signal;
    return new Promise(() => {});
  };
  const pending = observeProjectLaunch(launch, pins, { endpoint, fetchImpl });
  t.mock.timers.tick(10_001);
  await assert.rejects(pending, failure);
  assert.equal(signal.aborted, true);
});
