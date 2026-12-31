import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import { createTransferMessage } from "../src/capsules/transfer.js";
import {
  checkPublicTransfer,
  readPublicTransfer,
} from "../src/capsules/public-transfer.js";

// Synthetic wallet signatures. These bytes are never submitted.
function sample(mutate = () => {}) {
  const secret = randomBytes(32);
  const sender = bs58.encode(ed25519.getPublicKey(secret));
  const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
  const message = createTransferMessage({
    sender,
    recipient,
    lamports: "1234",
    recentBlockhash: bs58.encode(randomBytes(32)),
    format: "v0",
  });
  mutate(message);
  const sig = ed25519.sign(message, secret);
  secret.fill(0);
  const signature = bs58.encode(sig);
  const wire = Buffer.concat([Buffer.of(1), sig, message]);
  const record = {
    slot: 12345,
    version: 0,
    transaction: [wire.toString("base64"), "base64"],
    meta: {
      err: null,
      status: { Ok: null },
      fee: 5000,
      preBalances: [3000000, 1000000, 1],
      postBalances: [2993766, 1001234, 1],
      innerInstructions: [],
      loadedAddresses: { writable: [], readonly: [] },
      preTokenBalances: [],
      postTokenBalances: [],
      rewards: [],
    },
  };
  return { signature, sender, recipient, message, wire, record };
}

test("strictly binds a public record to an external signature and canonical transfer", () => {
  const { signature, sender, recipient, message, record } = sample();
  const result = checkPublicTransfer(signature, record);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(result, {
    signature,
    slot: record.slot,
    sender,
    recipient,
    lamports: "1234",
    feeLamports: 5000,
    message,
  });
  result.message.fill(0);
  assert.deepEqual(checkPublicTransfer(signature, record).message, message);
  for (const transactionIndex of [0, 1, 50]) {
    const indexed = checkPublicTransfer(signature, {
      ...record,
      transactionIndex,
    });
    assert.equal(indexed.transactionIndex, transactionIndex);
  }
  for (const transactionIndex of [null, undefined, -1, 1.5, "3", 2 ** 53])
    assert.throws(() =>
      checkPublicTransfer(signature, { ...record, transactionIndex }),
    );
});

test("public SOL records require their own success, wire and balance evidence", () => {
  const { signature, record } = sample();
  const expected = checkPublicTransfer(signature, record);
  for (const computeUnitsConsumed of [null, 0, Number.MAX_SAFE_INTEGER]) {
    const meta = { ...record.meta, computeUnitsConsumed };
    assert.deepEqual(checkPublicTransfer(signature, { ...record, meta }), expected);
  }
  function inherit(object, key) {
    const prototype = Object.create(Object.getPrototypeOf(object));
    prototype[key] = object[key];
    delete object[key];
    Object.setPrototypeOf(object, prototype);
  }
  for (const edit of [
    (r) => inherit(r, "slot"),
    (r) => inherit(r.meta, "err"),
    (r) => inherit(r.meta, "fee"),
    (r) => inherit(r.meta.loadedAddresses, "readonly"),
    (r) => inherit(r.transaction, 0),
    (r) => inherit(r.meta.preBalances, 1),
    (r) => inherit(r.meta.postBalances, 2),
    (r) => (r.meta.status = { __proto__: { Ok: null }, Err: "failed" }),
    (r) => Object.defineProperty(r.meta.status, "Err", { value: "failed" }),
    (r) => (r.transactionIndex = -0),
    ...[undefined, -0, "150", true, 0.5, -1, 2 ** 53].map(
      (units) => (r) => (r.meta.computeUnitsConsumed = units),
    ),
  ]) {
    const changed = structuredClone(record);
    edit(changed);
    assert.throws(() => checkPublicTransfer(signature, changed), undefined, edit.toString());
  }
});

test("rejects mismatched signatures, framing and noncanonical encoding", () => {
  const { signature, wire, record } = sample();
  assert.throws(() => checkPublicTransfer(sample().signature, record));
  for (const pos of [0, 1, 65, 166]) {
    const copy = Buffer.from(wire);
    copy[pos] ^= 1;
    assert.throws(() =>
      checkPublicTransfer(signature, {
        ...record,
        transaction: [copy.toString("base64"), "base64"],
      }),
    );
  }
  const encoded = record.transaction[0];
  // A one-byte final base64 group has four unused bits.
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const variant =
    encoded.slice(0, -3) +
    alphabet[alphabet.indexOf(encoded.at(-3)) + 1] +
    "==";
  assert.deepEqual(Buffer.from(variant, "base64"), wire);
  for (const transaction of [
    [variant, "base64"],
    [encoded, "base58"],
    [encoded, "base64", "extra"],
    [encoded.slice(0, -4), "base64"],
    [Buffer.concat([wire, Buffer.of(0)]).toString("base64"), "base64"],
  ])
    assert.throws(() =>
      checkPublicTransfer(signature, { ...record, transaction }),
    );
});

test("valid payer signature cannot substitute another account or message layout", () => {
  for (const mutate of [
    (b) => b.set(b.slice(5, 37), 37), // self-transfer
    (b) => b.set(ed25519.Point.ZERO.toBytes(), 37), // small order
    (b) => b.fill(255, 37, 69), // noncanonical wallet
    (b) => b.fill(0, 101, 133), // missing blockhash
    (b) => b.fill(0, 143, 151), // zero SOL
    (b) => b.fill(255, 143, 151), // outside safe integer range
    (b) => b[69]++, // another program
    (b) => b[133]++, // instruction count
    (b) => b[151]++, // lookup tables
  ]) {
    const { signature, record } = sample(mutate);
    assert.throws(() => checkPublicTransfer(signature, record));
  }
});

test("rejects inconsistent execution, fees, account effects and balances", () => {
  const { signature, record } = sample();
  for (const change of [
    { version: "legacy" },
    { slot: 0 },
    { slot: 2 ** 53 },
    { error: "failed" },
    { meta: null },
  ])
    assert.throws(() =>
      checkPublicTransfer(signature, { ...record, ...change }),
    );
  for (const patch of [
    { err: {} },
    { status: { Ok: null, Err: "ignored" } },
    { error: null },
    { returnData: {} },
    { rewards: [{}] },
    { preTokenBalances: [{}] },
    { postTokenBalances: [{}] },
    { innerInstructions: [{ index: 0 }] },
    { loadedAddresses: { writable: [], readonly: ["extra"] } },
    { fee: 4999, postBalances: [2993767, 1001234, 1] },
    { postBalances: [2993765, 1001234, 1] },
    { postBalances: [2993766, 1001233, 1] },
    { postBalances: [2993766, 1001234, 2] },
    { postBalances: [2993766, 1001234] },
    { preBalances: [3000000, 1000000, 2 ** 53] },
    { preBalances: [3000000, 1000000, -1] },
  ])
    assert.throws(() =>
      checkPublicTransfer(signature, {
        ...record,
        meta: { ...record.meta, ...patch },
      }),
    );
});

test("reads only finalized base64 on mainnet, rejects bad IDs before any I/O", async (t) => {
  const { signature, record } = sample();
  let genesis = mainnetGenesis;
  let result = record;
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { method, id, params } = JSON.parse(init.body);
    reads.push(method);
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    if (method === "getGenesisHash") assert.deepEqual(params, []);
    else {
      assert.equal(method, "getTransaction");
      assert.deepEqual(params, [
        signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ]);
    }
    return Response.json({
      id,
      jsonrpc: "2.0",
      result: method === "getGenesisHash" ? genesis : result,
    });
  });
  const sig = bs58.decode(signature);
  for (const bad of [
    "",
    "1".repeat(64),
    "0".repeat(88),
    "1" + signature,
    bs58.encode(sig.slice(1)),
    bs58.encode(Uint8Array.of(...sig.slice(0, 32), ...Buffer.alloc(32, 255))),
    bs58.encode(
      Uint8Array.of(...ed25519.Point.ZERO.toBytes(), ...sig.slice(32)),
    ),
  ])
    await assert.rejects(readPublicTransfer(bad));
  assert.deepEqual(reads, []);
  genesis = "wrong";
  await assert.rejects(readPublicTransfer(signature), /network/);
  assert.deepEqual(reads.splice(0), ["getGenesisHash"]);
  genesis = mainnetGenesis;
  result = null;
  await assert.rejects(readPublicTransfer(signature), {
    code: "QAVVI_NOT_FINALIZED",
  });
  assert.deepEqual(reads.splice(0), ["getGenesisHash", "getTransaction"]);
  result = record;
  assert.deepEqual(
    await readPublicTransfer(signature),
    checkPublicTransfer(signature, record),
  );
  assert.deepEqual(reads, ["getGenesisHash", "getTransaction"]);
});
