import assert from "node:assert/strict";
import test from "node:test";
import {
  devnetRpc,
  edgenetReadRpc,
  mainnetGenesis,
} from "../src/capsules/devnet-rpc.js";
import {
  checkPublicTransfer,
  readPublicTransfer,
} from "../src/capsules/public-transfer.js";
import { createSettlementReader } from "../src/capsules/settlement-reader.js";
import audit from "../examples/solana/public-payment/audit.json" with { type: "json" };
import saved from "../examples/solana/public-payment/transaction.json" with { type: "json" };
import demo from "../examples/solana/settlement-demo/expected.json" with { type: "json" };

const { signature } = audit;
const invalid = { message: "Could not verify the Solana RPC record." };
const params = [
  signature,
  {
    commitment: "finalized",
    encoding: "base64",
    maxSupportedTransactionVersion: 0,
  },
];

// The HTTP bytes are synthetic. No network reads or new signatures.
function transport(t, target = "getTransaction") {
  const calls = [];
  const mock = { calls, result: saved, edit: (s) => s };
  mock.fetcher = t.mock.method(globalThis, "fetch", async (_, init) => {
    const { method, id } = JSON.parse(init.body);
    calls.push(method);
    const result = method === "getGenesisHash" ? mainnetGenesis : mock.result;
    const text = JSON.stringify({ jsonrpc: "2.0", id, result });
    return new Response(method === target ? mock.edit(text) : text, {
      headers: { "content-type": "application/json" },
    });
  });
  return mock;
}

test("a public payment cannot hide conflicting fields or rounded numbers in a successful RPC reply", async (t) => {
  const mock = transport(t);
  assert.deepEqual(
    await readPublicTransfer(signature),
    checkPublicTransfer(signature, saved),
  );
  for (const [match, replacement] of [
    ['"result":', '"result":null,$&'],
    ['"id":', '"\\u0069d":"wrong",$&'],
    ['"err":', '"err":"AccountNotFound",$&'],
    ['"fee":', '"f\\u0065e":5001,$&'],
    [/"fee":\d+/, "$&.00000000000000001"],
    [/"slot":\d+/, "$&.00000000000000001"],
    [/"transactionIndex":\d+/, "$&.00000000000000001"],
    [/"preBalances":\[\d+/, "$&.00000000000000001"],
    [/"postBalances":\[\d+/, "$&.00000000000000001"],
    ['"version":0', '"version":1e-500'],
  ]) {
    const original = JSON.stringify({ id: "expected", result: saved });
    const edited = original.replace(match, replacement);
    assert.notEqual(edited, original);
    assert.deepEqual(JSON.parse(edited), JSON.parse(original));
    mock.edit = (s) => s.replace(match, replacement);
    mock.calls.length = 0;
    await assert.rejects(readPublicTransfer(signature), invalid, replacement);
    assert.deepEqual(mock.calls, ["getGenesisHash", "getTransaction"]);
  }
});

test("public transfers reject conflicting transaction labels and nested RPC envelopes", async (t) => {
  const mock = transport(t);
  const expected = checkPublicTransfer(signature, saved);
  const labeled = { ...saved, signature, transactionId: signature };
  mock.result = labeled;
  assert.deepEqual(checkPublicTransfer(signature, labeled), expected);
  assert.deepEqual(await readPublicTransfer(signature), expected);

  const other = demo.intent.transactionId;
  assert.notEqual(other, signature);
  for (const [field, value] of [
    ["signature", other],
    ["transactionId", other],
    ["jsonrpc", "2.0"],
    ["result", saved],
    ["error", null],
  ]) {
    await t.test(field, async () => {
      mock.result = { ...labeled, [field]: value };
      assert.throws(() => checkPublicTransfer(signature, mock.result));
      await assert.rejects(readPublicTransfer(signature));
    });
  }
});

test("a pending payment remains distinct from malformed or oversized evidence", async (t) => {
  const mock = transport(t);
  mock.result = null;
  await assert.rejects(readPublicTransfer(signature), {
    code: "QAVVI_NOT_FINALIZED",
  });
  mock.result = saved;
  mock.edit = (s) => s.padEnd(32768);
  assert.equal((await readPublicTransfer(signature)).slot, saved.slot);
  for (const edit of [
    (s) => s.padEnd(32769),
    (s) => s.replace("{", '{"error":"sensitive text",'),
    (s) => s.replace('"id":', '"other":'),
    (s) => s.replace("{", '{"extra":' + "[".repeat(32) + "]".repeat(32) + ","),
    (s) => Buffer.concat([Buffer.from(s), Buffer.of(255)]),
    () => '{"private":"sensitive text",',
  ]) {
    mock.edit = edit;
    await assert.rejects(readPublicTransfer(signature), invalid);
  }
});

test("a conflicting network identity stops both readers before payment lookup", async (t) => {
  const mock = transport(t, "getGenesisHash");
  mock.edit = (s) => s.replace('"result":', '"res\\u0075lt":"other",$&');
  const { read } = createSettlementReader({
    endpoint: "https://secondary.example",
    fetcher: mock.fetcher,
  });
  await assert.rejects(readPublicTransfer(signature), invalid);
  await assert.rejects(read("getGenesisHash", []), {
    message: "Secondary payment evidence unavailable.",
  });
  assert.deepEqual(mock.calls, ["getGenesisHash", "getGenesisHash"]);
});

test("the secondary provider cannot confirm a transaction with duplicate fields or an inexact fee", async (t) => {
  const mock = transport(t);
  const { read } = createSettlementReader({
    endpoint: "https://secondary.example",
    fetcher: mock.fetcher,
  });
  assert.deepEqual(await read("getTransaction", params), saved);
  for (const edit of [
    (s) => s.replace('"result":', '"result":"private",$&'),
    (s) => s.replace('"fee":5000', '"fee":5e3'),
  ]) {
    mock.edit = edit;
    await assert.rejects(read("getTransaction", params), {
      message: "Secondary payment evidence unavailable.",
    });
  }
  assert.deepEqual(mock.calls, Array(3).fill("getTransaction"));
});

test("devnet and Edgenet preserve display fractions and strings but reject ambiguous account indices", async (t) => {
  const mock = transport(t);
  mock.result = {
    version: "legacy",
    meta: {
      preTokenBalances: [
        {
          accountIndex: 1,
          uiTokenAmount: { amount: "123", decimals: 3, uiAmount: 0.123 },
        },
      ],
      logMessages: ['Unicode and punctuation \u03c0 : " {'],
    },
  };
  for (const read of [devnetRpc, edgenetReadRpc]) {
    const request = () => read(mock.fetcher, "getTransaction", params);
    mock.edit = (s) => s;
    assert.deepEqual(await request(), mock.result);
    mock.edit = (s) => s.replace('"accountIndex":1', "$&.00000000000000001");
    await assert.rejects(request(), invalid);
  }
});
