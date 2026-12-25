import assert from "node:assert/strict";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { mainnetBlockRpc } from "../src/capsules/devnet-rpc.js";
import { readPublicBlock } from "../src/capsules/public-block.js";

const signature = bs58.encode(
  ed25519.sign(Uint8Array.of(4), new Uint8Array(32)),
);
const other = bs58.encode(ed25519.sign(Uint8Array.of(5), new Uint8Array(32)));
const slot = 45123123;
const blockhash = bs58.encode(new Uint8Array(32).fill(3));

function fixture(t) {
  const status = {
    slot,
    confirmations: null,
    confirmationStatus: "finalized",
    err: null,
    status: { Ok: null },
  };
  const statuses = { context: { slot: slot + 1 }, value: [status] };
  const block = { blockhash, signatures: [other, signature] };
  const results = { getSignatureStatuses: statuses, getBlock: block };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.equal(init.referrerPolicy, "no-referrer");
    const { id, method, params } = JSON.parse(init.body);
    calls.push([method, params]);
    const result = results[method];
    if (result instanceof Response) return result;
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  return { status, statuses, block, results, calls };
}

test("corroborates a finalized slot and derives the index when omitted", async (t) => {
  const { calls, block, statuses, status } = fixture(t);
  const result = await readPublicBlock(signature, slot);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(result, { blockhash, transactionIndex: 1 });
  assert.deepEqual(calls, [
    [
      "getSignatureStatuses",
      [
        [signature],
        {
          searchTransactionHistory: true,
          commitment: "finalized",
          minContextSlot: slot,
        },
      ],
    ],
    [
      "getBlock",
      [
        slot,
        {
          transactionDetails: "signatures",
          commitment: "finalized",
          rewards: false,
          maxSupportedTransactionVersion: 0,
        },
      ],
    ],
  ]);
  block.signatures.reverse();
  statuses.context.slot = slot;
  delete status.status; // Deprecated field can be absent.
  assert.deepEqual(await readPublicBlock(signature, slot, 0), {
    blockhash,
    transactionIndex: 0,
  });
  await assert.rejects(readPublicBlock(signature, slot, 1), /position/);
});

test("rejects malformed signatures and positions without a network request", async (t) => {
  const { calls } = fixture(t);
  for (const value of [
    null,
    {},
    "",
    "1".repeat(64),
    "0".repeat(88),
    signature + "1",
  ])
    await assert.rejects(readPublicBlock(value, slot));
  for (const value of [null, -1, 0.5, "1", Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(readPublicBlock(signature, value), /position/);
    await assert.rejects(readPublicBlock(signature, slot, value), /position/);
  }
  await assert.rejects(readPublicBlock(signature, 0), /position/);
  for (const method of ["sendTransaction", "getTransaction", "getSlot"])
    assert.throws(() => mainnetBlockRpc(method, []));
  assert.deepEqual(calls, []);
});

test("stops before fetching a block on missing, stale or unsuccessful status", async (t) => {
  const { calls, results, statuses, status } = fixture(t);
  for (const value of [
    null,
    { context: { slot: slot - 1 }, value: [status] },
    { ...statuses, error: "failed" },
    { context: { slot: String(slot) }, value: [status] },
    { ...statuses, value: [] },
    { ...statuses, value: [null] },
    { ...statuses, value: [status, status] },
    ...[
      { slot: slot + 1 },
      { err: { InstructionError: [] } },
      { confirmationStatus: "confirmed" },
      { confirmationStatus: undefined },
      { confirmations: 1 },
      { status: { Ok: null, Err: "failed" } },
      { status: null },
      { error: true },
    ].map((patch) => ({ ...statuses, value: [{ ...status, ...patch }] })),
  ]) {
    results.getSignatureStatuses = value;
    await assert.rejects(
      readPublicBlock(signature, slot),
      /successful finalized/,
    );
  }
  assert.ok(calls.every(([method]) => method === "getSignatureStatuses"));
});

test("rejects missing, ambiguous and malformed block records", async (t) => {
  const { block, results } = fixture(t);
  for (const value of [
    null,
    {},
    { ...block, error: "failed" },
    { ...block, slot: slot + 1 },
    { ...block, transactions: [] },
    { ...block, blockhash: "1".repeat(32) },
    { ...block, blockhash: signature },
    { ...block, signatures: [other] },
    { ...block, signatures: [signature, other, signature] },
    { ...block, signatures: [null, signature] },
    { ...block, signatures: ["!", signature] },
    { ...block, signatures: signature },
  ]) {
    results.getBlock = value;
    await assert.rejects(readPublicBlock(signature, slot));
  }
  results.getBlock = block;
  await assert.rejects(readPublicBlock(signature, slot, 0), /position/);
});

test("enforces separate response limits, rejecting streamed excess without retries", async (t) => {
  const { calls, results } = fixture(t);
  results.getBlock = new Response(new Uint8Array(4 * 1024 * 1024 + 1));
  await assert.rejects(readPublicBlock(signature, slot), /RPC record/);
  results.getSignatureStatuses = new Response("{}", {
    headers: { "content-length": String(32 * 1024 + 1) },
  });
  await assert.rejects(readPublicBlock(signature, slot), /RPC record/);
  assert.deepEqual(
    calls.map(([method]) => method),
    ["getSignatureStatuses", "getBlock", "getSignatureStatuses"],
  );
});
