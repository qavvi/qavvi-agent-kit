import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { beforeEach, test } from "node:test";
import bs58 from "bs58";
import { blake3 } from "@noble/hashes/blake3.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { edgenetReadRpc } from "../src/capsules/devnet-rpc.js";
import {
  assembleEdgenetTransfer,
  buildEdgenetTransfer,
  inspectEdgenetMessage,
  inspectEdgenetTransfer,
} from "../src/capsules/edgenet.js";
import {
  inspectEdgenetSettlement,
  verifyEdgenetSettlement,
} from "../src/capsules/edgenet-settlement.js";
import {
  deriveMlDsa44Address,
  inspectTypedTransaction,
} from "../src/capsules/typed-signers.js";

// Synthetic lifetimes, one-use keys and a fake RPC only. No wallet or cluster.
const genesis = "wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk";
const randomAddress = () => bs58.encode(randomBytes(32));
beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network call."),
  );
});

// Independent v2 framing. Choose a different valid bump only to check the
// stricter canonical-address rule enforced by the single-transfer profile.
function sample(alternate = false) {
  const { publicKey, secretKey } = ml_dsa44.keygen();
  try {
    let signer = deriveMlDsa44Address(publicKey);
    if (alternate) {
      for (let bump = signer.bump - 1; bump >= 0; bump--) {
        try {
          signer = deriveMlDsa44Address(publicKey, bump);
          break;
        } catch (e) {
          assert.match(e.message, /off curve/);
        }
      }
      assert.equal(signer.canonical, false);
    }
    const sender = signer.address,
      recipient = randomAddress(),
      blockhash = randomAddress();
    const transfer = { sender, recipient, blockhash, lamports: "1000000" };
    const message = Buffer.alloc(164);
    message.set([0x82, 1, 0, 1], 0);
    message.writeUInt32LE(12, 4);
    message.set(bs58.decode(blockhash), 8);
    message.set([1, 3], 40);
    message.set(bs58.decode(sender), 42);
    message.set(bs58.decode(recipient), 74);
    message.writeUInt32LE(20000, 138);
    message.writeUInt32LE(65536, 142);
    message.set([2, 2, 12, 0, 0, 1], 146);
    message.writeUInt32LE(2, 152);
    message.writeBigUInt64LE(1000000n, 156);
    const signature = ml_dsa44.sign(message, secretKey, {
      context: bs58.decode(sender),
    });
    const wire = Buffer.concat([
      message,
      Buffer.of(1, signer.bump),
      publicKey,
      signature,
    ]);
    const transactionId = Buffer.from(
      blake3
        .create()
        .update(Buffer.from("solana-tx-message-v1"))
        .update(message)
        .digest(),
    ).toString("hex");
    const expected = {
      wire,
      transactionId,
      sender,
      recipient,
      lamports: transfer.lamports,
    };
    const record = {
      version: 2,
      slot: 1017,
      transaction: [wire.toString("base64"), "base64"],
      meta: {
        err: null,
        fee: 5000,
        preBalances: [4000000, 1234567, 1],
        postBalances: [2995000, 2234567, 1],
        loadedAddresses: { writable: [], readonly: [] },
        innerInstructions: [],
        preTokenBalances: [],
        postTokenBalances: [],
      },
    };
    return { transfer, message, publicKey, signature, expected, record };
  } finally {
    secretKey.fill(0);
  }
}

function changed(bytes, index) {
  const copy = Buffer.from(bytes);
  copy[index] ^= 1;
  return copy;
}

test("native transfer requires one canonical ML-DSA-44 payer and matches the message-derived ID", () => {
  const { transfer, message, publicKey, signature, expected } = sample();
  assert.deepEqual(Buffer.from(buildEdgenetTransfer(transfer)), message);
  assert.deepEqual(inspectEdgenetMessage(message), {
    ...transfer,
    transactionId: expected.transactionId,
  });
  const wire = assembleEdgenetTransfer({ message, publicKey, signature });
  assert.deepEqual(Buffer.from(wire), expected.wire);
  const verified = inspectEdgenetTransfer(wire);
  assert.deepEqual(verified, {
    ...transfer,
    transactionId: expected.transactionId,
    version: 2,
    feePayer: transfer.sender,
    feePayerScheme: "ML-DSA-44",
    messageSha256: createHash("sha256").update(message).digest("hex"),
    signaturesVerified: true,
  });
  assert.ok(Object.isFrozen(verified));
  const alternate = sample(true);
  assert.equal(
    inspectTypedTransaction(alternate.expected.wire).feePayer.canonical,
    false,
  );
  assert.throws(() => inspectEdgenetTransfer(alternate.expected.wire));
  assert.throws(() =>
    assembleEdgenetTransfer({
      message: alternate.message,
      publicKey: alternate.publicKey,
      signature: alternate.signature,
    }),
  );
});

test("assembly and settlement reject extra fields and never evaluate getters", async () => {
  const { message, publicKey, signature, expected } = sample();
  const input = { message, publicKey, signature };
  assert.throws(() => assembleEdgenetTransfer({ ...input, send: true }));
  let reads = 0;
  for (const name of Object.keys(input)) {
    const item = { ...input };
    Object.defineProperty(item, name, {
      enumerable: true,
      get() {
        reads++;
        return input[name];
      },
    });
    assert.throws(() => assembleEdgenetTransfer(item));
  }
  const bad = { ...expected };
  Object.defineProperty(bad, "wire", {
    enumerable: true,
    get() {
      reads++;
      return expected.wire;
    },
  });
  await assert.rejects(verifyEdgenetSettlement(bad));
  assert.equal(reads, 0);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("invalid policies, messages, substituted keys and unsigned changes cannot pass", () => {
  const { transfer, message, publicKey, signature, expected } = sample();
  for (const patch of [
    { recipient: transfer.sender },
    { sender: "" },
    { blockhash: "bad" },
    { recipient: "11111111111111111111111111111111" },
    { priorityFee: 1 },
    ...["0", "01", "1.2", 1, "1000000001"].map((lamports) => ({ lamports })),
  ])
    assert.throws(() => buildEdgenetTransfer({ ...transfer, ...patch }));
  for (const lamports of ["1", "1000000000"])
    assert.equal(
      inspectEdgenetMessage(buildEdgenetTransfer({ ...transfer, lamports }))
        .lamports,
      lamports,
    );
  for (const i of [
    0, 1, 2, 3, 4, 40, 41, 106, 138, 142, 146, 147, 148, 150, 151, 152, 160,
  ])
    assert.throws(() => inspectEdgenetMessage(changed(message, i)));
  const wrong = sample();
  for (const patch of [
    { publicKey: wrong.publicKey },
    { signature: wrong.signature },
    { signature: signature.slice(1) },
    { message: changed(message, 74) },
  ])
    assert.throws(() =>
      assembleEdgenetTransfer({ message, publicKey, signature, ...patch }),
    );
  for (const i of [8, 42, 74, 156, 164, 165, 166, 1478, 3897])
    assert.throws(() => inspectEdgenetTransfer(changed(expected.wire, i)));
  assert.throws(() => inspectEdgenetTransfer(expected.wire.subarray(0, -1)));
  assert.throws(() =>
    inspectEdgenetTransfer(Buffer.concat([expected.wire, Buffer.of(0)])),
  );
});

test("offline settlement accounts for transfer and fee but never asserts finality", () => {
  const { record, expected } = sample();
  const result = inspectEdgenetSettlement(record, expected);
  assert.deepEqual(result, {
    ...inspectEdgenetTransfer(expected.wire),
    slot: 1017,
    feeLamports: 5000,
    payerDebitLamports: 1005000,
    recipientCreditLamports: 1000000,
    finalized: false,
  });
  assert.ok(Object.isFrozen(result));
  assert.throws(() => inspectEdgenetSettlement(null, expected), {
    code: "QAVVI_NOT_FINALIZED",
  });
});

test("direct settlement checks transaction positions and labels on the same result", () => {
  const { record, expected } = sample();
  const inspect = (patch) => inspectEdgenetSettlement({ ...record, ...patch }, expected);
  const baseline = inspect({});
  for (const transactionIndex of [null, 0, 7])
    assert.deepEqual(inspect({ transactionIndex, transactionId: expected.transactionId }), baseline);
  for (const transactionIndex of ["0", false, [], {}, -1, -0, 0.5, 2 ** 53, undefined])
    assert.throws(() => inspect({ transactionIndex }));
  const inherited = (values) => Object.setPrototypeOf(new Array(values.length), values);
  for (const patch of [
    { signature: "0".repeat(64) },
    { transactionId: "0".repeat(64) },
    { jsonrpc: "2.0", result: null },
    { meta: Object.create(record.meta) },
    { transaction: inherited(record.transaction) },
    { meta: { ...record.meta, preBalances: inherited(record.meta.preBalances) } },
    { meta: { ...record.meta, status: { __proto__: { Ok: null }, Err: "failed" } } },
    { meta: { ...record.meta, loadedAddresses: Object.create(record.meta.loadedAddresses) } },
  ])
    assert.throws(() => inspect(patch));
});

test("transfer settlement checks reported compute against the signed 20,000 CU limit", () => {
  const { record, expected } = sample();
  const inspect = () => inspectEdgenetSettlement(record, expected);
  const baseline = inspect();
  Object.setPrototypeOf(record.meta, { computeUnitsConsumed: 20_001 });
  assert.deepEqual(inspect(), baseline);
  for (const units of [null, 0, 150, 20_000]) {
    record.meta.computeUnitsConsumed = units;
    assert.deepEqual(inspect(), baseline);
  }
  for (const units of [20_001, -1, -0, 1.5, "150", true, [1], {}, undefined, NaN]) {
    record.meta.computeUnitsConsumed = units;
    assert.throws(inspect, /compute/);
  }
});

test("settlement rejects changed wire, failed execution, wrong fee, unbalanced accounts and hidden effects", () => {
  const { record, expected } = sample();
  for (const patch of [
    { version: 1 },
    { slot: 0 },
    { slot: 1.5 },
    { slot: Number.MAX_SAFE_INTEGER + 1 },
    { transaction: [record.transaction[0], "base58"] },
    { transaction: [...record.transaction, 1] },
    { transaction: [changed(expected.wire, 160).toString("base64"), "base64"] },
    { meta: null },
  ])
    assert.throws(() =>
      inspectEdgenetSettlement({ ...record, ...patch }, expected),
    );
  for (const patch of [
    { err: { InstructionError: [0, "InvalidArgument"] } },
    { error: { message: "failed" } },
    { status: { Err: "failed" } },
    { status: { Ok: null, Err: "failed" } },
    { rewards: [{}] },
    { postBalances: [2995000, 2234567, ,] },
    { fee: "5000" },
    { fee: 0, postBalances: [3000000, 2234567, 1] },
    { fee: 5001, postBalances: [2994999, 2234567, 1] },
    { postBalances: [3000000, 2234567, 1] },
    { postBalances: [2995000, 2234566, 1] },
    { postBalances: [2995000, 2234567, 2] },
    { preBalances: [4000000, 1234567] },
    { preBalances: [4000000, 1234567, 1, 0] },
    { postBalances: [2995000, 2234567, -1] },
    { preBalances: [4000000.5, 1234567, 1] },
    { preBalances: [4000000, 1234567, 2 ** 53] },
    { loadedAddresses: {} },
    { loadedAddresses: "invalid" },
    { loadedAddresses: { writable: [] } },
    { loadedAddresses: { readonly: [] } },
    { loadedAddresses: { writable: null, readonly: [] } },
    { loadedAddresses: { writable: [], readonly: {} } },
    { loadedAddresses: { writable: [randomAddress()], readonly: [] } },
    { loadedAddresses: { readonly: [randomAddress()], writable: [] } },
    { loadedAddresses: { writable: [], readonly: [], other: [expected.sender] } },
    { returnData: { programId: expected.sender, data: ["AQ==", "base64"] } },
    { innerInstructions: [{}] },
    { postTokenBalances: [{}] },
    { preTokenBalances: [{}] },
  ])
    assert.throws(() =>
      inspectEdgenetSettlement(
        { ...record, meta: { ...record.meta, ...patch } },
        expected,
      ),
    );
});

test("unpinned sender, recipient, amount, wire or transaction ID fail before the first RPC", async () => {
  const { expected } = sample();
  for (const patch of [
    { sender: randomAddress() },
    { recipient: randomAddress() },
    { lamports: "1000001" },
    { wire: changed(expected.wire, 156) },
    { transactionId: "0".repeat(64) },
    { url: "https://test.invalid" },
    { commitment: "processed" },
  ])
    await assert.rejects(verifyEdgenetSettlement({ ...expected, ...patch }));
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("only the pinned Edgenet genesis and the exact finalized v2 record establish settlement", async () => {
  const { record, expected } = sample();
  const calls = [];
  let network = genesis,
    response = record;
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const { jsonrpc, method, id, params, ...extra } = JSON.parse(init.body);
    assert.equal(jsonrpc, "2.0");
    assert.deepEqual(extra, {});
    calls.push(method);
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      return Response.json({ jsonrpc: "2.0", id, result: network });
    }
    assert.equal(method, "getTransaction");
    assert.deepEqual(params, [
      expected.transactionId,
      {
        encoding: "base64",
        maxSupportedTransactionVersion: 2,
        commitment: "finalized",
      },
    ]);
    return Response.json({ jsonrpc: "2.0", id, result: response });
  });
  const final = await verifyEdgenetSettlement(expected);
  assert.deepEqual(final, {
    ...inspectEdgenetSettlement(record, expected),
    finalized: true,
  });
  assert.deepEqual(calls, ["getGenesisHash", "getTransaction"]);
  network = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  await assert.rejects(verifyEdgenetSettlement(expected), /mismatch/);
  assert.equal(calls.length, 3);
  network = genesis;
  response = null;
  await assert.rejects(verifyEdgenetSettlement(expected), {
    code: "QAVVI_NOT_FINALIZED",
  });
  response = { ...record, meta: { ...record.meta, fee: 0 } };
  await assert.rejects(verifyEdgenetSettlement(expected), /mismatch/);
  assert.deepEqual(calls.slice(3), [
    "getGenesisHash",
    "getTransaction",
    "getGenesisHash",
    "getTransaction",
  ]);
  response = record;
  record.meta.computeUnitsConsumed = 20_001;
  await assert.rejects(verifyEdgenetSettlement(expected), /compute/);
  record.meta.computeUnitsConsumed = 20_000;
  assert.deepEqual(await verifyEdgenetSettlement(expected), final);
  response = { ...record, transactionIndex: "0" };
  await assert.rejects(verifyEdgenetSettlement(expected));
  response = { ...record, transactionIndex: 0, signature: "0".repeat(64) };
  await assert.rejects(verifyEdgenetSettlement(expected));
  response = { ...record, transactionIndex: 0, signature: expected.transactionId };
  assert.deepEqual(await verifyEdgenetSettlement(expected), final);
  record.meta.returnData = null;
  assert.deepEqual(await verifyEdgenetSettlement(expected), final);
  record.meta.returnData = { programId: expected.sender, data: ["AQ==", "base64"] };
  await assert.rejects(verifyEdgenetSettlement(expected));
  record.meta.returnData = null;
  record.meta.loadedAddresses.other = [expected.sender];
  await assert.rejects(verifyEdgenetSettlement(expected));
});

test("the Edgenet reader refuses writes and rejects an unrelated RPC reply", async () => {
  for (const method of ["sendTransaction", "requestAirdrop"]) {
    assert.throws(() => edgenetReadRpc(globalThis.fetch, method, []), /RPC/);
  }
  assert.equal(globalThis.fetch.mock.callCount(), 0);
  const { record, expected } = sample();
  globalThis.fetch.mock.mockImplementation(async (_url, init) => {
    const { method, id, jsonrpc } = JSON.parse(init.body);
    if (method === "getGenesisHash") {
      return Response.json({ jsonrpc, id, result: genesis });
    }
    return Response.json({ jsonrpc, id: "stale", result: record });
  });
  await assert.rejects(verifyEdgenetSettlement(expected), /RPC/);
  assert.equal(globalThis.fetch.mock.callCount(), 2);
});
