import assert from "node:assert/strict";
import { test } from "node:test";
import bs58 from "bs58";
import { createMerchantReader } from "../examples/solana/merchant/reader.mjs";

const endpoint = "https://secondary.example/path/SECRET?token=PRIVATE";
const signature = bs58.encode(new Uint8Array(64).fill(7));
const options = { encoding: "base64", maxSupportedTransactionVersion: 0, commitment: "finalized" };
const unavailable = { message: "Secondary payment evidence unavailable." };

test("the separate reader sends only canonical read requests and omits credentials from its origin", async () => {
  const calls = [];
  const reader = createMerchantReader({ endpoint, fetcher: async (url, init) => {
    assert.equal(url, endpoint);
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.cache, "no-store");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.ok(init.signal instanceof AbortSignal);
    const value = JSON.parse(init.body);
    calls.push(value);
    const result = calls.length === 1 ? "network" : null;
    return Response.json({ jsonrpc: "2.0", id: value.id, result });
  } });
  assert.equal(JSON.stringify(reader), '{"origin":"https://secondary.example"}');
  assert.equal(await reader.read("getGenesisHash", []), "network");
  assert.equal(await reader.read("getTransaction", [signature, options]), null);
  assert.notEqual(calls[0].id, calls[1].id);
  assert.deepEqual(calls, [
    { jsonrpc: "2.0", id: calls[0].id, method: "getGenesisHash", params: [] },
    { jsonrpc: "2.0", id: calls[1].id, method: "getTransaction", params: [signature, options] },
  ]);
});

test("a merchant cannot point the alternate reader at the primary or supply an arbitrary request", async () => {
  let calls = 0;
  const fetcher = async () => { calls++; throw Error("PRIVATE"); };
  for (const url of [
    "https://api.mainnet.solana.com", "https://API.MAINNET-BETA.solana.com.:443",
    "http://secondary.example", "https://u:SECRET@secondary.example", endpoint + "#fragment", "bad SECRET",
  ]) {
    assert.throws(() => createMerchantReader({ endpoint: url, fetcher }),
      { message: "Configure a separate HTTPS mainnet reader on the server." });
  }
  const { read } = createMerchantReader({ endpoint, fetcher });
  for (const args of [
    ["sendTransaction", []], ["getGenesisHash", ["extra"]],
    ["getTransaction", [signature, { ...options, commitment: "confirmed" }]],
    ["getTransaction", [signature, { ...options, token: "PRIVATE" }]],
    ["getTransaction", ["1".repeat(64), options]], ["getTransaction", ["bad", options]],
    ["getGenesisHash", [], { signal: AbortSignal.abort(Error("PRIVATE")) }],
  ]) await assert.rejects(read(...args), unavailable);
  assert.equal(calls, 0);
});

test("secondary reader withholds invalid envelopes and never forwards provider diagnostics", async () => {
  for (const make of [
    () => { throw Error(endpoint); },
    () => new Response("SECRET", { status: 429 }),
    () => Response.json({ jsonrpc: "2.0", id: "wrong", result: [] }),
    id => Response.json({ jsonrpc: "2.0", id, error: { message: endpoint }, result: "ok" }),
    id => Response.json({ jsonrpc: "2.0", id, result: "ok" }, { headers: { "content-length": "60000" } }),
    id => Response.json({ jsonrpc: "2.0", id, result: "x".repeat(32768) }),
    id => new Response(JSON.stringify({ jsonrpc: "2.0", id, result: "ok" })),
    id => Response.json({ jsonrpc: "2.0", id }),
  ]) {
    const reader = createMerchantReader({ endpoint, fetcher: async (_, init) => make(JSON.parse(init.body).id) });
    await assert.rejects(reader.read("getGenesisHash", []), unavailable);
  }
});
