import { test } from "node:test";
import assert from "node:assert/strict";
import bs58 from "bs58";
import { inspectVaultMarket } from "../src/capsules/vault-market.js";

const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const programId = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";
const programData = "DMawCQzbgNTmbzaESc7o6pvL1KAeetY8zA7jNpzntHhU";
const upgradeAuthority = "FytDrVzDybM1TwFQPGb8qaxZR7dBCzNeqT3vtQsceZQK";
const minContextSlot = 463522947;

function query({
  network = genesis,
  slot = minContextSlot,
  mutate = () => {},
} = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    assert.equal(url, "https://api.mainnet-beta.solana.com");
    assert.equal(init.redirect, "error");
    const { method, params, id } = JSON.parse(init.body);
    calls.push(method);
    const reply = (result) => Response.json({ jsonrpc: "2.0", id, result });
    if (method === "getGenesisHash") return reply(network);
    assert.equal(method, "getMultipleAccounts");
    assert.deepEqual(params, [
      [programId, programData],
      { commitment: "finalized", encoding: "base64", minContextSlot },
    ]);
    const program = Buffer.alloc(36);
    program.writeUInt32LE(2);
    program.set(bs58.decode(programData), 4);
    const data = Buffer.alloc(45 + 793824);
    data.writeUInt32LE(3);
    data.writeBigUInt64LE(463522946n, 4);
    data[12] = 1;
    data.set(bs58.decode(upgradeAuthority), 13);
    const rows = [program, data].map((bytes, i) => ({
      owner: loader,
      executable: i === 0,
      space: bytes.length,
      data: bytes,
    }));
    mutate(rows);
    return reply({
      context: { slot },
      value: rows.map(
        (row) =>
          row && { ...row, data: [row.data.toString("base64"), "base64"] },
      ),
    });
  };
  return { calls, result: inspectVaultMarket({ minContextSlot, fetch }) };
}

test("account metadata alone cannot stand in for the approved Raydium code", async () => {
  const { calls, result } = query();
  await assert.rejects(result, /bytecode hash mismatch/);
  assert.deepEqual(calls, ["getGenesisHash", "getMultipleAccounts"]);
});

test("stale snapshots, alternate cluster, pointer, loader or upgrade metadata fail closed", async () => {
  const wrong = query({ network: "devnet" });
  await assert.rejects(wrong.result, /deployment/);
  assert.equal(wrong.calls.length, 1);
  await assert.rejects(
    query({ slot: minContextSlot - 1 }).result,
    /deployment/,
  );
  for (const mutate of [
    (r) => (r[0].data[4] ^= 1),
    (r) => (r[1].owner = programId),
    (r) => (r[0].executable = false),
    (r) => (r[1].executable = true),
    (r) => (r[1].data[4] ^= 1),
    (r) => (r[1].data[12] = 0),
    (r) => (r[1].data[13] ^= 1),
    (r) => r[1].space--,
    (r) => (r[1] = null),
  ])
    await assert.rejects(query({ mutate }).result, /deployment/);
  for (const input of [
    { minContextSlot: 0 },
    { minContextSlot, programId },
    { minContextSlot, codeSha256: "untrusted" },
  ])
    await assert.rejects(
      inspectVaultMarket({
        ...input,
        fetch: () => assert.fail("unexpected RPC"),
      }),
      /deployment|fields/,
    );
});

test(
  "explicit public RPC check matches the reviewed release without returning executable data",
  { skip: process.env.QAVVI_TEST_VAULT_MARKET !== "1" },
  async () => {
    const info = await inspectVaultMarket({ minContextSlot });
    assert.ok(info.slot >= minContextSlot);
    assert.deepEqual(info, {
      slot: info.slot,
      programId,
      deploymentSlot: 463522946,
      codeSha256:
        "c383e1c5b1f578f3d1bf42f12360fca67225b9adda0f3b6c293ad0d6b966818d",
      upgradeAuthority,
    });
  },
);
