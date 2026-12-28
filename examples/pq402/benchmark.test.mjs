import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkEdgenet, verifyFixtures } from "./benchmark.mjs";

const genesis = "AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC";
const id = "c665b43b0729f5755fa06d8672084c9c8de635b7b4837ead3a275d0ce758d5b6";
const bytes = readFileSync(
  new URL("./fixtures/edgenet_settlement.bin", import.meta.url),
).toString("base64");

test("both clients verify originals and reject changed signatures offline", (t) => {
  const network = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected read"),
  );
  const report = verifyFixtures();
  assert.deepEqual(verifyFixtures(), report);
  assert.equal(network.mock.callCount(), 0);
  assert.deepEqual(
    report.map((r) => [
      r.fixture,
      r.signerCount,
      r.messageBytes,
      r.typedSignatureBytes,
      r.transactionBytes,
      r.remainingBytes,
      r.rejectedSignatureChanges,
    ]),
    [
      ["edgenet-v2-tx.bin", 1, 998, 3734, 4732, 3460, 1],
      ["edgenet_settlement.bin", 2, 164, 7468, 7632, 560, 2],
    ],
  );
  for (const item of report) {
    assert.equal(item.scheme, "ML-DSA-44");
    assert.equal(item.qavviVerified, true);
    assert.equal(item.pq402Verified, true);
  }
  assert.equal(report[1].transactionId, id);
});

// Mock only the four allowed reads, preserving the RPC request IDs.
function records() {
  const record = {
    version: 2,
    transaction: [bytes, "base64"],
    meta: {
      fee: 10000,
      err: null,
      status: { Ok: null },
      computeUnitsConsumed: 150,
      preBalances: [9000050000, 1000000000, 1],
      postBalances: [9000041000, 999999000, 1],
    },
  };
  const tx = { slot: 769025, transactionIndex: 0, ...record };
  const block = {
    blockhash: "HeMUTzxZ2S1EsBGhC8gHtGvJiXmKiR9Kn8soNYV9PwQa",
    transactions: [structuredClone(record)],
  };
  const results = [genesis, tx, block, genesis];
  const calls = [];
  async function fetcher(url, options) {
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(options.method, "POST");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    const request = JSON.parse(options.body);
    calls.push([request.method, request.params]);
    return Response.json({
      jsonrpc: "2.0",
      id: request.id,
      result: results.shift(),
    });
  }
  return { calls, fetcher, results, tx, block };
}

test("explicit lookup compares bytes, fee and both sets of balances", async () => {
  const { fetcher, calls } = records();
  const report = await checkEdgenet(fetcher);
  const options = {
    commitment: "finalized",
    encoding: "base64",
    maxSupportedTransactionVersion: 2,
  };
  assert.deepEqual(calls, [
    ["getGenesisHash", []],
    ["getTransaction", [id, options]],
    ["getBlock", [769025, { ...options, rewards: false }]],
    ["getGenesisHash", []],
  ]);
  assert.equal(report.transactionBytesMatched, true);
  assert.equal(report.blockBytesMatched, true);
  assert.equal(report.reportedFeeLamports, 10000);
  assert.equal(report.reportedComputeUnits, 150);
});

test("a reset before or after the reads invalidates the observation", async () => {
  for (const index of [0, 3]) {
    const { fetcher, calls, results } = records();
    results[index] = "changed";
    await assert.rejects(checkEdgenet(fetcher), /genesis changed/);
    assert.equal(calls.length, index + 1);
  }
});

test("a missing, contradictory or duplicate record fails closed", async () => {
  const changes = [
    ({ results }) => { results[1] = null; },
    ({ tx }) => { tx.slot++; },
    ({ tx }) => { tx.transaction[0] = "other"; },
    ({ tx }) => { tx.meta.err = "failed"; },
    ({ tx }) => { tx.meta.fee++; },
    ({ block }) => { block.blockhash = "changed"; },
    ({ block }) => { block.transactions[0].transaction[0] = "other"; },
    ({ block }) => { block.transactions[0].meta.postBalances[1]++; },
    ({ block }) => { block.transactions.push(block.transactions[0]); },
  ];
  for (const change of changes) {
    const fixture = records();
    change(fixture);
    await assert.rejects(checkEdgenet(fixture.fetcher));
  }
});
