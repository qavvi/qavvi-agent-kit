import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { vaultPlan } from "../src/capsules/vault-preview.js";
import { packSingleProgramV1 } from "../src/capsules/vector-v1.js";
import {
  inspectVaultTransaction,
  inspectVaultSettlement,
  verifyVaultSettlement,
} from "../src/capsules/vault-settlement.js";

const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const candidate = "DZe5ANXBu7nsma8pa6HJjToKsGoMYVdmtkqJq4dXdHar";
const original = JSON.parse(
  readFileSync(new URL("./fixtures/vault-swap.json", import.meta.url)),
);
const u64 = (n) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(n));
  return bytes;
};

// The test uses the public Rust fixture's approval. For a different program
// we rederive that same public test identity and sign a sample at slot 1000.
// All balances and RPC responses below are synthetic.
function fixture({
  programId = original.programId,
  computeLimit = 600000,
  mutate,
  out = 28142n,
} = {}) {
  const expected = {
    programId,
    publicKey: Buffer.from(original.publicKey, "base64"),
    nonce: "0",
    slot: 1000,
    validUntilSlot: 1090,
    amountIn: "500000",
    minimumAmountOut: "27500",
    maxFeeLamports: "5000",
  };
  let data = Buffer.from(original.data, "base64");
  let accounts = original.accounts;
  if (programId !== original.programId) {
    const { secretKey } = ml_dsa44.keygen(
      sha256(Buffer.from("Qavvi public fixture only. Never fund.")),
    );
    const plan = vaultPlan(expected);
    accounts = plan.accounts;
    data = Buffer.concat([plan.header, ml_dsa44.sign(plan.digest, secretKey)]);
    secretKey.fill(0);
  }
  const testSeed = sha256(
    Buffer.from("Test fee payer for offline vault records only"),
  );
  expected.feePayer = bs58.encode(ed25519.getPublicKey(testSeed));
  const keys = accounts.map((address, i) => ({
    address,
    writable: [0, 3, 4, 5, 6, 7, 11].includes(i),
    signer: false,
  }));
  const message = packSingleProgramV1(
    programId,
    expected.feePayer,
    bs58.encode(sha256(data)),
    [{ keys, data }],
    computeLimit,
  );
  mutate?.(message);
  const feeSignature = ed25519.sign(message, testSeed);
  testSeed.fill(0);
  expected.signedTransaction = Buffer.concat([message, feeSignature]);
  expected.signature = bs58.encode(feeSignature);

  const table = Array.from({ length: 15 }, (_, i) =>
    bs58.encode(message.subarray(42 + i * 32, 74 + i * 32)),
  );
  const index = (key) => table.indexOf(key);
  const [
    vault,
    authority,
    ,
    ,
    source,
    destination,
    inputVault,
    outputVault,
    token,
    wsol,
    usdc,
    ,
    ray,
  ] = accounts;
  const preBalances = table.map(() => 5_000_000);
  const postBalances = [...preBalances];
  postBalances[0] -= 5000;
  const preTokenBalances = [],
    postTokenBalances = [];
  for (const [key, owner, mint, delta] of [
    [source, vault, wsol, -500000n],
    [inputVault, authority, wsol, 500000n],
    [destination, vault, usdc, out],
    [outputVault, authority, usdc, -out],
  ]) {
    const accountIndex = index(key);
    const row = (n) => ({
      accountIndex,
      owner,
      mint,
      programId: token,
      uiTokenAmount: { amount: String(n), decimals: mint === wsol ? 9 : 6 },
    });
    const base = mint === wsol ? 1000000n : 9007199254740993n;
    preTokenBalances.push(row(base));
    postTokenBalances.unshift(row(base + delta));
    if (mint === wsol) postBalances[accountIndex] += Number(delta);
  }
  const cpi = (program, stackHeight, keys, payload) => ({
    programIdIndex: index(program),
    stackHeight,
    accounts: keys.map(index),
    data: bs58.encode(Uint8Array.from(payload)),
  });
  const instructions = [
    cpi(
      ray,
      2,
      [...accounts.slice(0, 9), token, ...accounts.slice(9, 12)],
      [143, 190, 90, 218, 196, 30, 51, 222, ...u64(500000), ...u64(27500)],
    ),
    cpi(token, 3, [source, wsol, inputVault, vault], [12, ...u64(500000), 9]),
    cpi(
      token,
      3,
      [outputVault, usdc, destination, authority],
      [12, ...u64(out), 6],
    ),
  ];
  const meta = {
    fee: 5000,
    err: null,
    status: { Ok: null },
    loadedAddresses: { writable: [], readonly: [] },
    preBalances,
    postBalances,
    preTokenBalances,
    postTokenBalances,
    innerInstructions: [{ index: 0, instructions }],
  };
  const record = {
    version: 1,
    slot: 1012,
    transaction: [expected.signedTransaction.toString("base64"), "base64"],
    meta,
  };
  return { expected, record };
}

test("both signatures and all four balance deltas match the public vault instruction offline", () => {
  const { record, expected } = fixture();
  const result = inspectVaultTransaction(expected);
  assert.equal(result.digest, original.digest);
  assert.equal(result.vault, original.accounts[0]);
  assert.equal(result.destination, original.accounts[5]);
  assert.deepEqual(inspectVaultSettlement(record, expected), {
    ...result,
    slot: 1012,
    fee: 5000,
    amountOut: "28142",
    finalized: false,
  });
  assert.equal(Object.isFrozen(result), true);
  for (const slot of [1000, 1090]) {
    assert.equal(
      inspectVaultSettlement({ ...record, slot }, expected).slot,
      slot,
    );
  }
});

test("an independent program, ML-DSA key, approval window, nonce, terms and payer are required", () => {
  const { expected } = fixture();
  for (const patch of [
    { programId: candidate },
    { programId: undefined },
    { publicKey: new Uint8Array(1312) },
    { nonce: "1" },
    { slot: 900 },
    { validUntilSlot: 1091 },
    { amountIn: "500001" },
    { minimumAmountOut: "27499" },
    { feePayer: candidate },
    { signature: "" },
    { maxFeeLamports: "-1" },
    { fetch: () => {} },
    { signedTransaction: expected.signedTransaction.slice(0, -1) },
  ])
    assert.throws(() => inspectVaultTransaction({ ...expected, ...patch }));
  expected.signedTransaction[8] ^= 1;
  assert.throws(() => inspectVaultTransaction(expected), /signature/);
});

test("re-signing the envelope cannot replace accounts, permissions or the ML-DSA signature", () => {
  for (const byte of [
    0,
    1,
    3,
    4,
    40,
    41,
    74,
    522 + 3,
    530,
    531,
    532,
    534,
    547 + 9,
    547 + 25,
    547 + 33,
  ]) {
    const { expected } = fixture({
      mutate: (msg) => {
        msg[byte] ^= 1;
      },
    });
    assert.throws(
      () => inspectVaultTransaction(expected),
      undefined,
      "offset " + byte,
    );
  }
});

test("records must match signed bytes, slot, fee, token movements and inner calls exactly", () => {
  const { record, expected } = fixture();
  for (const mutate of [
    (r) => (r.slot = 999),
    (r) => (r.slot = 1091),
    (r) => (r.version = 0),
    (r) => (r.transaction[0] += "A"),
    (r) => (r.meta.err = {}),
    (r) => (r.meta.status = { Err: {} }),
    (r) => r.meta.loadedAddresses.writable.push(candidate),
    (r) => (r.meta.fee = 5001),
    (r) => r.meta.postBalances[0]++,
    (r) => r.meta.postBalances[1]++,
    (r) => (r.meta.preTokenBalances[0].owner = candidate),
    (r) => (r.meta.postTokenBalances[0].uiTokenAmount.amount = "1"),
    (r) => (r.meta.preTokenBalances[0].uiTokenAmount.decimals = 6),
    (r) => r.meta.postTokenBalances.push(r.meta.postTokenBalances[0]),
    (r) => (r.meta.innerInstructions[0].index = 1),
    (r) => r.meta.innerInstructions[0].instructions[0].accounts.reverse(),
    (r) => (r.meta.innerInstructions[0].instructions[1].stackHeight = 2),
    (r) => (r.meta.innerInstructions[0].instructions[2].data += "1"),
    (r) => r.meta.innerInstructions[0].instructions.pop(),
  ]) {
    const edited = structuredClone(record);
    mutate(edited);
    assert.throws(() => inspectVaultSettlement(edited, expected));
  }
  const worse = fixture({ out: 27499n });
  assert.throws(
    () => inspectVaultSettlement(worse.record, worse.expected),
    /balances/,
  );
  assert.throws(
    () =>
      inspectVaultSettlement(record, { ...expected, maxFeeLamports: "4999" }),
    /cap/,
  );
});

test("offline vault records require numeric observations within the signed limits", () => {
  const limit = 512345;
  const byteLimit = 2_097_152;
  const { record, expected } = fixture({
    computeLimit: limit,
    mutate: (message) => {
      const offset = 42 + 15 * 32 + 4;
      const view = new DataView(message.buffer, message.byteOffset);
      view.setUint32(offset, byteLimit, true);
    },
  });
  const inspect = () => inspectVaultSettlement(record, expected);
  const original = inspect();
  record.meta.loadedAccountsDataSize = byteLimit;
  assert.deepEqual(inspect(), original);
  record.meta.loadedAccountsDataSize++;
  assert.throws(inspect, /signed byte limit/);
  delete record.meta.loadedAccountsDataSize;
  record.signature = record.transactionId = expected.signature;
  for (const value of [null, 0, limit]) {
    record.transactionIndex = value;
    record.meta.computeUnitsConsumed = value;
    assert.deepEqual(inspect(), original);
  }
  for (const value of [undefined, "0", -0, -1, 1.5, 2 ** 53, true]) {
    record.transactionIndex = value;
    assert.throws(inspect, /index|integer/);
    record.transactionIndex = 0;
    record.meta.computeUnitsConsumed = value;
    assert.throws(inspect, /compute/);
    record.meta.computeUnitsConsumed = limit;
  }
  record.meta.computeUnitsConsumed++;
  assert.throws(inspect, /compute/);
});

test("vault accounting rejects misplaced or inherited evidence and array gaps", () => {
  const { record, expected } = fixture();
  for (const change of [
    r => { r.signature = candidate; },
    r => { r.transactionId = candidate; },
    r => { r.result = {}; },
    r => { r.meta.error = null; },
    r => { Object.defineProperty(r.meta, "error", { value: "failed" }); },
    r => { delete r.meta.status; r.meta.error = "failed"; },
    r => { r.meta.rewards = [{}]; },
    r => { r.meta.loadedAddresses.extra = []; },
    r => { delete r.meta.preBalances[1]; },
    r => { r.meta.preBalances[14] = r.meta.postBalances[14] = -0; },
    r => { r.meta.innerInstructions[0].index = -0; },
    r => { r.meta = Object.create(r.meta); },
    r => { r.meta.preTokenBalances[0] = Object.create(r.meta.preTokenBalances[0]); },
    r => {
      const accounts = r.meta.innerInstructions[0].instructions[0].accounts;
      Object.setPrototypeOf(accounts, accounts.slice());
      delete accounts[0];
    },
  ]) {
    const copy = structuredClone(record);
    change(copy);
    assert.throws(() => inspectVaultSettlement(copy, expected), String(change));
  }
});

test("only a finalized mainnet read can return finalized true, with no broadcast or approval data sent", async (t) => {
  const { record, expected } = fixture({ programId: candidate });
  const results = { getGenesisHash: genesis, getTransaction: record };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "error");
    const { id, method, params } = JSON.parse(request.body);
    assert.ok(Object.hasOwn(results, method));
    assert.deepEqual(
      params,
      method === "getGenesisHash"
        ? []
        : [
            expected.signature,
            {
              commitment: "finalized",
              maxSupportedTransactionVersion: 1,
              encoding: "base64",
            },
          ],
    );
    calls.push(method);
    return Response.json({ jsonrpc: "2.0", id, result: results[method] });
  });
  await assert.rejects(verifyVaultSettlement(fixture().expected), /test vault/);
  await assert.rejects(verifyVaultSettlement({ ...expected, nonce: "2" }));
  assert.deepEqual(calls, []);
  results.getGenesisHash = "wrong";
  await assert.rejects(verifyVaultSettlement(expected), /network/);
  assert.deepEqual(calls, ["getGenesisHash"]);
  results.getGenesisHash = genesis;
  results.getTransaction = null;
  await assert.rejects(verifyVaultSettlement(expected), {
    code: "QAVVI_NOT_FINALIZED",
  });
  results.getTransaction = record;
  const mutable = structuredClone(expected);
  const pending = verifyVaultSettlement(mutable);
  mutable.signedTransaction.fill(0);
  mutable.amountIn = "1";
  const result = await pending;
  assert.deepEqual(result, {
    ...inspectVaultSettlement(record, expected),
    finalized: true,
  });
  assert.deepEqual(calls, [
    "getGenesisHash",
    "getGenesisHash",
    "getTransaction",
    "getGenesisHash",
    "getTransaction",
  ]);
  record.meta.computeUnitsConsumed = 600001;
  await assert.rejects(verifyVaultSettlement(expected), /compute/);
  record.meta.computeUnitsConsumed = 600000;
  record.meta.error = { message: "untrusted provider message" };
  await assert.rejects(verifyVaultSettlement(expected), {
    message: "Invalid transaction metadata.",
  });
  delete record.meta.error;
  record.transactionId = "untrusted provider label";
  await assert.rejects(verifyVaultSettlement(expected), /label/);
  assert.equal(calls.length, 11);
});
