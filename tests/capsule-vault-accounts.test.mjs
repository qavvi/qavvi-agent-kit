import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import bs58 from "bs58";
import { inspectVaultAccounts } from "../src/capsules/vault-accounts.js";

const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const programId = "DZe5ANXBu7nsma8pa6HJjToKsGoMYVdmtkqJq4dXdHar";
const system = "11111111111111111111111111111111";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const feePayer = "6x5SYnLroiN7WYq8NQYU9KHcH4YjpBbwpUfVu3EB7ieH";
const vault = "ELEBZyGLHqV3noLV7tFRq1dvp6MHftNPpQfgdaYtfqkB";
const keys = [
  feePayer,
  vault,
  "J6p5EFxLnRunvawEytXA5mH8F5GN7mknBxixghnnVafY",
  "HvWBvZgC4X6gQYHHuMNnLRU3Wj94B3jtC3hG3FzkUaqu",
  "37YSQ8UamenT7bx65bbMrxjSfxuqjBS4dCGkeZZpXa16",
  "FZCAT2TUHvJgXrqUkn8nujj7jDUMyTWGbEx6eHABHX3B",
];
const wsol = "So11111111111111111111111111111111111111112";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const publicKey = Buffer.from(
  Array.from({ length: 1312 }, (_, i) => (i * 3) % 256),
);

function account(owner, data, lamports) {
  return { owner, data, space: data.length, lamports, executable: false };
}

function spl(owner, mint, balance) {
  const bytes = Buffer.alloc(165);
  bytes.set(bs58.decode(mint));
  bytes.set(bs58.decode(owner), 32);
  bytes.writeBigUInt64LE(BigInt(balance), 64);
  bytes[108] = 1;
  if (mint === wsol) {
    bytes[109] = 1;
    bytes.writeBigUInt64LE(754475n, 113);
  }
  return account(token, bytes, 754475 + (mint === wsol ? balance : 0));
}

function fixture() {
  const state = Buffer.alloc(21872);
  state.write("QAVVIV01");
  state.writeBigUInt64LE(9007199254740993n, 8);
  state.set(publicKey, 16);
  state.writeUInt32LE(321, 1328);
  state.set(
    createHash("shake256", { outputLength: 64 }).update(publicKey).digest(),
    21808,
  );
  return {
    slot: 125,
    genesis,
    rows: [
      account(system, Buffer.alloc(0), 50000000),
      account(programId, state, 56650000),
      spl(vault, wsol, 500000),
      spl(vault, usdc, 0),
      spl(feePayer, wsol, 100),
      spl(feePayer, usdc, 17000),
    ],
  };
}

function run(f, patch = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    assert.equal(url, "https://api.mainnet-beta.solana.com");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    calls.push(method);
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      return Response.json({ jsonrpc: "2.0", id, result: f.genesis });
    }
    assert.equal(method, "getMultipleAccounts");
    assert.deepEqual(params, [
      keys,
      { commitment: "finalized", encoding: "base64", minContextSlot: 120 },
    ]);
    const value = f.rows.map((r) =>
      r === null ? null : { ...r, data: [r.data.toString("base64"), "base64"] },
    );
    f.edit?.(value);
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { context: { slot: f.slot }, value },
    });
  };
  const result = inspectVaultAccounts({
    programId,
    publicKey,
    feePayer,
    minContextSlot: 120,
    fetch,
    ...patch,
  });
  return { result, calls };
}

test("one finalized account read validates the vault and all four token balances", async () => {
  const key = Buffer.from(publicKey);
  const { calls, result } = run(fixture(), { publicKey: key });
  key.fill(0);
  const resolved = await result;
  assert.equal(Object.isFrozen(resolved), true);
  assert.deepEqual(resolved, {
    slot: 125,
    status: "ready",
    nonce: "9007199254740993",
    payerLamports: "50000000",
    vaultLamports: "56650000",
    source: "500000",
    destination: "0",
    payerWsol: "100",
    payerUsdc: "17000",
  });
  assert.deepEqual(calls, ["getGenesisHash", "getMultipleAccounts"]);
});

test("missing accounts and zero balances remain distinguishable", async () => {
  const f = fixture();
  f.rows.fill(null, 1);
  assert.deepEqual(await run(f).result, {
    slot: 125,
    status: "absent",
    nonce: null,
    payerLamports: "50000000",
    vaultLamports: "0",
    source: null,
    destination: null,
    payerWsol: null,
    payerUsdc: null,
  });
  const registered = fixture();
  registered.rows.fill(null, 2);
  registered.rows[1].data.writeBigUInt64LE(0n, 8);
  const result = await run(registered).result;
  assert.equal(result.status, "ready");
  assert.equal(result.nonce, "0");
  assert.equal(result.source, null);
});

test("retired vault retains the terminal nonce and cannot look like an absent account", async () => {
  const f = fixture();
  const tombstone = Buffer.alloc(16);
  tombstone.write("QAVVIEND");
  tombstone.writeBigUInt64LE(9n, 8);
  f.rows[1] = account(programId, tombstone, 370800);
  f.rows[2] = null;
  f.rows[3] = null;
  const result = await run(f).result;
  assert.equal(result.status, "retired");
  assert.equal(result.nonce, "9");
  assert.equal(result.vaultLamports, "370800");
  tombstone.writeBigUInt64LE(0n, 8);
  await assert.rejects(run(f).result, /tombstone/);
  tombstone.write("QAVVIV01");
  await assert.rejects(run(f).result, /tombstone/);
});

test("strict account ownership, prepared key, token and wrapped balance checks reject corruption", async () => {
  for (const change of [
    (r) => r.pop(),
    (r) => (r[0] = null),
    (r) => (r[0].owner = programId),
    (r) => (r[0].executable = true),
    (r) => (r[0].lamports = 2 ** 53),
    (r) => (r[0] = account(system, Buffer.of(1), 10)),
    (r) => (r[1].owner = system),
    (r) => (r[1].executable = true),
    (r) => (r[1].data[0] ^= 1),
    (r) => (r[1].data[16] ^= 1),
    (r) => (r[1].data[21871] ^= 1),
    (r) => r[1].data.fill(0, 1328, 21808),
    (r) => r[1].data.writeUInt32LE(8380417, 1328),
    (r) => r[1].data.writeBigUInt64LE(2n ** 64n - 1n, 8),
    (r) => (r[1] = account(programId, r[1].data.subarray(0, 11632), 56650000)),
    (r) => (r[2].data[0] ^= 1),
    (r) => (r[2].data[32] ^= 1),
    (r) => (r[2].data[72] = 1),
    (r) => (r[2].data[108] = 2),
    (r) => (r[2].data[109] = 0),
    (r) => (r[2].data[113] ^= 1),
    (r) => r[2].lamports++,
    (r) => (r[3].owner = system),
    (r) => (r[3].data[129] = 1),
    (r) => (r[3].data[109] = 1),
    (r) => r[4].lamports--,
    (r) => (r[5].data[121] = 1),
    (r) => (r[5].data[32] ^= 1),
    (r) => (r[5].executable = true),
    (r) => r[5].space++,
  ]) {
    const f = fixture();
    change(f.rows);
    await assert.rejects(run(f).result, Error, String(change));
  }
});

test("reject stale snapshots, malformed base64 and unsupported inputs without follow-up calls", async () => {
  const wrong = run({ ...fixture(), genesis: "devnet" });
  await assert.rejects(wrong.result, /mainnet/);
  assert.deepEqual(wrong.calls, ["getGenesisHash"]);
  for (const patch of [
    { publicKey: new Uint8Array(1311) },
    { programId: feePayer },
    { feePayer: system },
    { minContextSlot: 0 },
    { minContextSlot: 2.5 },
    { endpoint: "https://example.org" },
    { send: true },
  ]) {
    const { calls, result } = run(fixture(), patch);
    await assert.rejects(result);
    assert.deepEqual(calls, []);
  }
  for (const patch of [
    { slot: 119 },
    { slot: 121.2 },
    { edit: (rows) => (rows[1].data[1] = "base58") },
    { edit: (rows) => (rows[1].data[0] = "!".repeat(rows[1].data[0].length)) },
    { edit: (rows) => (rows[0].data[0] = "AA==") },
  ])
    await assert.rejects(run({ ...fixture(), ...patch }).result, /vault/);
});
