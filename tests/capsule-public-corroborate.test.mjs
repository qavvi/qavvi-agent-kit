import assert from "node:assert/strict";
import test from "node:test";
import bs58 from "bs58";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import { corroborate } from "../examples/solana/public-payment/corroborate.mjs";
import audit from "../examples/solana/public-payment/audit.json" with { type: "json" };
import saved from "../examples/solana/public-payment/transaction.json" with { type: "json" };

const source = "https://solana-rpc.publicnode.com";
const { slot, signature, transactionIndex, blockhash } = audit;

function setup(t, target, edit) {
  const tx = structuredClone(saved);
  const signatures = Array.from({ length: transactionIndex }, (_, i) =>
    bs58.encode(new Uint8Array(64).fill(i + 1)),
  );
  signatures.push(signature);
  const block = { blockhash, signatures };
  const replies = {
    getGenesisHash: mainnetGenesis,
    getTransaction: tx,
    getBlock: block,
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, source);
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.ok(init.signal instanceof AbortSignal);
    const { method, id, params } = JSON.parse(init.body);
    calls.push([method, params]);
    const result = replies[method];
    if (result instanceof Response) return result;
    if (method === target)
      return new Response(
        edit(JSON.stringify({ jsonrpc: "2.0", id, result })),
        {
          headers: { "content-type": "application/json" },
        },
      );
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  return { calls, replies, tx, block };
}

test("only the fixed public signature and slot go to PublicNode", async (t) => {
  const { calls, tx } = setup(t);
  delete tx.transactionIndex;
  assert.deepEqual(await corroborate(), {
    source,
    comparison: "match",
    slot,
    transactionIndex,
    blockhash,
  });
  const options = {
    commitment: "finalized",
    maxSupportedTransactionVersion: 0,
  };
  assert.deepEqual(calls, [
    ["getGenesisHash", []],
    ["getTransaction", [signature, { ...options, encoding: "base64" }]],
    [
      "getBlock",
      [slot, { ...options, transactionDetails: "signatures", rewards: false }],
    ],
  ]);
});

const methods = ["getGenesisHash", "getTransaction", "getBlock"];
for (const [i, target] of methods.entries()) {
  test("comparison stops at a conflicting " + target + " result", async (t) => {
    const { calls } = setup(t, target, (s) =>
      s.replace('"result":', '"result":null,$&'),
    );
    await assert.rejects(corroborate(), {
      message: "Invalid Solana RPC response JSON.",
    });
    assert.deepEqual(
      calls.map(([method]) => method),
      methods.slice(0, i + 1),
    );
  });
}

test("disagrees on absolute balances even if the deltas and fee agree", async (t) => {
  const { tx, calls } = setup(t);
  tx.meta.preBalances[0]++;
  tx.meta.postBalances[0]++;
  await assert.rejects(corroborate());
  assert.equal(calls.length, 2);
});

test("checks the transaction, blockhash and unique position", async (t) => {
  const { block, tx } = setup(t);
  tx.transactionIndex++;
  await assert.rejects(corroborate());
  tx.transactionIndex--;
  tx.meta.fee++;
  await assert.rejects(corroborate());
  tx.meta.fee--;
  block.blockhash = mainnetGenesis;
  await assert.rejects(corroborate());
  block.blockhash = blockhash;
  block.signatures.push(signature);
  await assert.rejects(corroborate());
  block.signatures.pop();
  block.signatures.reverse();
  await assert.rejects(corroborate());
  tx.transaction[0] = "A".repeat(292);
  block.signatures.reverse();
  await assert.rejects(corroborate());
});

test("stops on a wrong chain, oversized stream, redirect or wrong response id", async (t) => {
  const { calls, replies } = setup(t);
  for (const result of [
    blockhash,
    new Response(new Uint8Array(32769), {
      headers: { "content-type": "application/json" },
    }),
    Response.redirect(source),
    Response.json({ jsonrpc: "2.0", id: 0, result: mainnetGenesis }),
  ]) {
    replies.getGenesisHash = result;
    await assert.rejects(corroborate());
  }
  assert.equal(calls.length, 4);
});
