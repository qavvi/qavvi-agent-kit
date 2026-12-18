import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import bs58 from "bs58";
import { inspectMainnetProgram } from "../src/capsules/mainnet-program.js";

const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const system = "11111111111111111111111111111111";
const keys = [
  "74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv",
  "vectorcLBXJ2TuoKuUygkEi6FWqvBnbHDEDWoYamfjV",
  "MLDSA44TaUaTDm3hyxNPM5JTq4ZnjVLeRKicWeXuWzA",
  "4QGrtQkj1ofFfNGZzFSsMXUZBXeXWpQepgx4AANhCLQS",
  "A1g9sf9scPmKMtFcPBkkbYE5XsaPckhdNsPrhxAG97Ae",
  "6PDuNt34R1E3aejvGnXSF6aVmZQdctn3dAJUziXVem1r",
  "txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL",
];

function account(data, executable = false, owner = loader) {
  return {
    owner,
    executable,
    space: data.length,
    data: [data.toString("base64"), "base64"],
  };
}

function fixture() {
  const header = Buffer.alloc(36);
  header.writeUInt32LE(2);
  header.set(bs58.decode(keys[5]), 4);
  const release = Buffer.alloc(45 + 128);
  release.writeUInt32LE(3);
  release.writeBigUInt64LE(80n, 4);
  release[12] = 1;
  release.fill(5, 13, 45);
  release.set([127, 69, 76, 70], 45);
  return { header, release, slot: 100, genesis };
}

function run(state) {
  const requests = [];
  const fetch = async (url, options) => {
    assert.equal(url, "https://api.mainnet-beta.solana.com");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    assert.equal(options.cache, "no-store");
    const { method, id, params } = JSON.parse(options.body);
    requests.push(method);
    let result;
    if (requests.length === 1) {
      assert.equal(method, "getGenesisHash");
      assert.deepEqual(params, []);
      result = state.genesis;
    } else {
      assert.equal(requests.length, 2);
      assert.equal(method, "getMultipleAccounts");
      assert.deepEqual(params, [
        keys,
        { encoding: "base64", commitment: "finalized" },
      ]);
      const value = [
        null,
        account(Buffer.alloc(0), false, system),
        account(state.header, true),
        null,
        null,
        account(state.release),
        account(
          Buffer.from([1, 73, 0, 0, 0, 0, 0, 0, 0]),
          false,
          "Feature111111111111111111111111111111111111",
        ),
      ];
      state.change?.(value);
      result = { context: { slot: state.slot }, value };
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  return { requests, promise: inspectMainnetProgram({ fetch }) };
}

test("one finalized mainnet snapshot distinguishes presence from trust", async () => {
  const state = fixture();
  const { requests, promise } = run(state);
  const result = await promise;
  assert.deepEqual(requests, ["getGenesisHash", "getMultipleAccounts"]);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), {
    network: "mainnet-beta",
    genesisHash: genesis,
    slot: 100,
    verified: false,
    transactionV1: { address: keys[6], active: true, activationSlot: 73 },
    programs: [
      { address: keys[0], role: "devnet-vector", status: "missing" },
      { address: keys[1], role: "published-vector", status: "not-executable" },
      {
        address: keys[2],
        role: "ml-dsa-44-verifier",
        status: "unverified",
        programData: keys[5],
        deploymentSlot: 80,
        upgradeAuthority: bs58.encode(Buffer.alloc(32, 5)),
        codeBytes: 128,
        codeSha256: createHash("sha256")
          .update(state.release.subarray(45))
          .digest("hex"),
      },
    ],
  });
});

test("immutable or changed code and other loaders never enable a route", async () => {
  const state = fixture();
  const before = await run(state).promise;
  state.release[12] = 0;
  state.release[172] = 1;
  state.change = (accounts) => {
    accounts[0] = account(Buffer.alloc(32), true, system);
  };
  const after = await run(state).promise;
  assert.equal(after.verified, false);
  assert.equal(after.programs[0].status, "unsupported-loader");
  assert.equal(after.programs[2].status, "unverified");
  assert.equal(after.programs[2].upgradeAuthority, null);
  assert.notEqual(before.programs[2].codeSha256, after.programs[2].codeSha256);
});

test("missing or pending format activation cannot imply readiness", async () => {
  for (const change of [
    (a) => (a[6] = null),
    (a) => (a[6].data[0] = Buffer.alloc(9).toString("base64")),
  ]) {
    const result = await run({ ...fixture(), change }).promise;
    assert.equal(result.transactionV1.active, false);
    assert.equal(result.transactionV1.activationSlot, null);
    assert.equal(result.verified, false);
  }
});

test("wrong genesis stops before any account reads", async () => {
  const { promise, requests } = run({ ...fixture(), genesis: "devnet" });
  await assert.rejects(promise, /mainnet required/);
  assert.deepEqual(requests, ["getGenesisHash"]);
});

test("rejects mismatched or malformed Program and ProgramData records", async () => {
  for (const mutate of [
    (s) => (s.slot = 0),
    (s) => (s.header[0] = 3),
    (s) => s.header.set(bs58.decode(keys[4]), 4),
    (s) => (s.release[0] = 2),
    (s) => (s.release[12] = 2),
    (s) => s.release.writeBigUInt64LE(101n, 4),
    (s) => (s.release = s.release.subarray(0, 45)),
    (s) => (s.change = (a) => a.pop()),
    (s) => (s.change = (a) => (a[5] = null)),
    (s) => (s.change = (a) => (a[5].owner = system)),
    (s) => (s.change = (a) => (a[5].executable = true)),
    (s) => (s.change = (a) => (a[5].data[1] = "base58")),
    (s) => (s.change = (a) => (a[5].data[0] = "!".repeat(232))),
    (s) => (s.change = (a) => (a[5].space = 172)),
    (s) => (s.change = (a) => (a[6].owner = system)),
    (s) => (s.change = (a) => (a[6].executable = true)),
    (s) =>
      (s.change = (a) =>
        (a[6].data[0] = Buffer.alloc(9, 1).toString("base64"))),
  ]) {
    const state = fixture();
    mutate(state);
    await assert.rejects(run(state).promise, /Invalid Solana program snapshot/);
  }
});
