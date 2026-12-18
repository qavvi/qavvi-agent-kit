import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import bs58 from "bs58";
import {
  inspectVaultDeployment,
  estimateVaultRent,
} from "../src/capsules/vault-deployment.js";

const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const feature = "Feature111111111111111111111111111111111111";
const programId = "4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi";
const programData = "2c3ojRd17KfRwQtJFTaedayTr3Nw7k6oQFApHjMC35ct";
const authority = "8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR";
const txV1 = "txv1aq4pp281K9um3tnPgkfX8UqtFT6wcVW3hNezGLL";
const sbfV3 = "5cC3foj77CWun58pC51ebHFUWavHWKarWyR5UUik7dnC";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const encode = (value, executable = false, owner = loader) => ({
  data: [value.toString("base64"), "base64"],
  owner,
  executable,
  space: value.length,
});

function fixture() {
  // A miniature ELF header and segment for parser tests only.
  const code = Buffer.alloc(256);
  code.set([127, 69, 76, 70, 2, 1, 1]);
  code.writeUInt16LE(3, 16);
  code.writeUInt16LE(247, 18);
  code.writeUInt32LE(1, 20);
  code.writeBigUInt64LE(64n, 32);
  code.writeUInt32LE(3, 48);
  code.writeUInt16LE(64, 52);
  code.writeUInt16LE(56, 54);
  code.writeUInt16LE(1, 56);
  code.writeUInt32LE(1, 64);
  code.writeUInt32LE(1, 68);
  code.writeBigUInt64LE(120n, 72);
  code.writeBigUInt64LE(136n, 96);
  code.fill(9, 120);
  const header = Buffer.alloc(36);
  header.writeUInt32LE(2);
  header.set(bs58.decode(programData), 4);
  const meta = Buffer.alloc(45);
  meta.writeUInt32LE(3);
  meta.writeBigUInt64LE(80n, 4);
  meta[12] = 1;
  meta.set(bs58.decode(authority), 13);
  const pin = {
    programId,
    codeBytes: code.length,
    codeSha256: hash(code),
    upgradeAuthority: authority,
  };
  return { code, header, meta, pin, pad: Buffer.alloc(32), bank: 90 };
}

function rpc(handler) {
  const calls = [];
  const fetch = async (url, init) => {
    assert.equal(url, "https://api.mainnet-beta.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const { id, method, params } = JSON.parse(init.body);
    calls.push([method, params]);
    const result = handler(method, params);
    return Response.json({ jsonrpc: "2.0", id, result });
  };
  return { fetch, calls };
}

function run(f) {
  const { fetch, calls } = rpc((method, params) => {
    if (method === "getGenesisHash") return f.genesis ?? genesis;
    assert.equal(method, "getMultipleAccounts");
    assert.deepEqual(params, [
      [programId, programData, txV1, sbfV3],
      { encoding: "base64", commitment: "finalized" },
    ]);
    const value = [
      encode(f.header, true),
      encode(Buffer.concat([f.meta, f.code, f.pad])),
      encode(Buffer.from([1, 50, 0, 0, 0, 0, 0, 0, 0]), false, feature),
      encode(Buffer.from([1, 40, 0, 0, 0, 0, 0, 0, 0]), false, feature),
    ];
    f.change?.(value);
    return { value, context: { slot: f.bank } };
  });
  return { calls, result: inspectVaultDeployment({ ...f.pin, fetch }) };
}

test("release check binds both loader accounts and required features at one finalized bank", async () => {
  const f = fixture();
  f.pin.deploymentSlot = 80;
  const { calls, result } = run(f);
  const actual = await result;
  assert.deepEqual(
    calls.map((x) => x[0]),
    ["getGenesisHash", "getMultipleAccounts"],
  );
  assert.deepEqual(actual, {
    verified: true,
    network: "mainnet-beta",
    genesisHash: genesis,
    slot: 90,
    ...f.pin,
    programData,
    allocatedCodeBytes: 288,
    transactionV1Slot: 50,
    sbfV3Slot: 40,
  });
  assert.ok(Object.isFrozen(actual));
});

test("immutable authority follows the loader option tag, including after a finalization", async () => {
  const f = fixture();
  f.meta[12] = 0;
  await assert.rejects(run(f).result, /authority/);
  f.pin.upgradeAuthority = null;
  f.pad = Buffer.alloc(0);
  assert.equal((await run(f).result).upgradeAuthority, null);
  f.meta[12] = 1;
  await assert.rejects(run(f).result, /authority/);
});

test("release mismatch, inactive features, loader substitution, padding and stale bank all reject", async () => {
  for (const mutate of [
    (f) => (f.header[0] = 3),
    (f) => (f.header[4] ^= 1),
    (f) => (f.header = f.header.subarray(0, 35)),
    (f) => (f.meta[0] = 2),
    (f) => (f.meta[12] = 2),
    (f) => (f.meta[14] ^= 1),
    (f) => (f.code[222] ^= 8),
    (f) => (f.pad[0] = 1),
    (f) => f.pin.codeBytes++,
    (f) => (f.pin.deploymentSlot = 79),
    (f) => f.meta.writeBigUInt64LE(39n, 4),
    (f) => (f.bank = 80),
    (f) => (f.bank = 75),
    (f) => (f.change = (r) => r.pop()),
    (f) => (f.change = (r) => (r[0] = null)),
    (f) => (f.change = (r) => (r[0].executable = false)),
    (f) => (f.change = (r) => (r[1].executable = true)),
    (f) => (f.change = (r) => (r[0].owner = feature)),
    (f) => (f.change = (r) => (r[1].owner = feature)),
    (f) => (f.change = (r) => (r[1].data[1] = "base58")),
    (f) => (f.change = (r) => r[1].space--),
    (f) => (f.change = (r) => (r[2].owner = loader)),
    (f) => (f.change = (r) => (r[3].executable = true)),
    (f) => (f.change = (r) => (r[3] = null)),
    (f) => (f.change = (r) => (r[2] = encode(Buffer.alloc(9), false, feature))),
    (f) =>
      (f.change = (r) => (r[3] = encode(Buffer.alloc(9, 1), false, feature))),
    (f) => {
      f.pad = Buffer.alloc(0);
      f.code = f.code.subarray(0, 239);
    },
  ]) {
    const f = fixture();
    mutate(f);
    await assert.rejects(run(f).result, /vault|slot|feature/i, String(mutate));
  }
});

test("even a matching release hash cannot admit non-ELF, truncated segment or an exit stub", async () => {
  for (const mutate of [
    (c) => (c[0] = 0),
    (c) => (c[48] = 2),
    (c) => c.writeBigUInt64LE(140n, 96),
    (c) => c.writeBigUInt64LE(8n, 96),
  ]) {
    const f = fixture();
    mutate(f.code);
    f.pin.codeSha256 = hash(f.code);
    await assert.rejects(run(f).result, /ELF|segment/);
  }
});

test("fixture and invalid pins fail before RPC, a different chain stops before account reads", async () => {
  for (const patch of [
    { programId: "DeHfaNPvmehX3FwqtEmXmsQcC7JQMLPYUn5UnJkBLQz3" },
    { codeSha256: "abcd" },
    { codeBytes: 0 },
    { codeBytes: 128 },
    { codeBytes: 1e8 },
    { upgradeAuthority: undefined },
    { upgradeAuthority: "" },
    { deploymentSlot: 0 },
    { send: true },
  ]) {
    const f = fixture();
    Object.assign(f.pin, patch);
    const { calls, result } = run(f);
    await assert.rejects(result);
    assert.deepEqual(calls, []);
  }
  const { calls, result } = run({ ...fixture(), genesis: "devnet" });
  await assert.rejects(result, /mainnet/);
  assert.deepEqual(calls, [["getGenesisHash", []]]);
});

test("rent estimate accounts separately for transient funds, four token accounts and retirement", async () => {
  const { calls, fetch } = rpc((method, params) => {
    if (method === "getGenesisHash") return genesis;
    assert.equal(method, "getMinimumBalanceForRentExemption");
    assert.deepEqual(params[1], { commitment: "finalized" });
    return (params[0] + 128) * 2575;
  });
  const estimate = await estimateVaultRent({ codeBytes: 200000, fetch });
  assert.deepEqual(
    calls.slice(1).map(([, params]) => params[0]),
    [36, 200045, 200037, 21872, 165, 16],
  );
  assert.deepEqual(estimate, {
    network: "mainnet-beta",
    genesisHash: genesis,
    codeBytes: 200000,
    programLamports: "422300",
    programDataLamports: "515445475",
    bufferLamports: "515424875",
    vaultLamports: "56650000",
    tokenAccountLamports: "754475",
    tombstoneLamports: "370800",
    deploymentLamports: "515867775",
    setupLamports: "59667900",
    peakLamports: "575535675",
  });
});

test("malformed and cross-cluster rent quotes never produce partial totals", async () => {
  const inconsistent = rpc((method, params) => {
    if (method === "getGenesisHash") return genesis;
    return params[0] === 256 + 37 ? 101 : 100;
  });
  await assert.rejects(
    estimateVaultRent({ codeBytes: 256, fetch: inconsistent.fetch }),
    /Inconsistent deployment rent/,
  );
  for (const bad of [0, -4, 1.2, 2 ** 53, "100", null]) {
    const { calls, fetch } = rpc((m) =>
      m === "getGenesisHash" ? genesis : bad,
    );
    await assert.rejects(estimateVaultRent({ codeBytes: 256, fetch }), /rent/);
    assert.equal(calls.length, 2);
  }
  const { calls, fetch } = rpc(() => "devnet");
  await assert.rejects(estimateVaultRent({ codeBytes: 256, fetch }), /mainnet/);
  assert.equal(calls.length, 1);
});
