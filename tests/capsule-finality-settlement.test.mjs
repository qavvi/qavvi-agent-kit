import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  snapshotIntent,
  verifyReplaySettlement,
} from "../src/capsules/finality-settlement.js";
import { createTransferMessage } from "../src/capsules/transfer.js";

// No finality or inclusion claims here. Only test accounting and signatures
// against synthetic replay data for the chosen location.
const address = (n) => bs58.encode(new Uint8Array(32).fill(n));
const location = {
  genesisHash: address(3),
  slot: "1250",
  blockId: address(4),
  firstShredIndex: 32,
  entryIndex: 1,
  transactionIndex: 2,
};

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network call."),
  );
});

function fixture(format = "v0", edit = () => {}) {
  const key = ed25519.utils.randomPrivateKey();
  try {
    const sender = bs58.encode(ed25519.getPublicKey(key));
    const recipient = address(2);
    const lamports = "1000000";
    const message = createTransferMessage({
      sender,
      recipient,
      lamports,
      recentBlockhash: address(5),
      format,
    });
    edit(message);
    const signature = ed25519.sign(message, key);
    const wire = Uint8Array.of(1, ...signature, ...message);
    const intent = {
      sender,
      recipient,
      lamports,
      transactionId: bs58.encode(signature),
      maxFeeLamports: "5000",
    };
    const execution = {
      ...location,
      wire: wire.slice(),
      retained: true,
      err: null,
      feeLamports: "5000",
      preBalances: ["2000000", "0", "1"],
      postBalances: ["995000", "1000000", "1"],
    };
    return { ...location, wire, intent, execution };
  } finally {
    key.fill(0);
  }
}

test("legacy and v0 require the expected signer, signature, amount and net lamport movements", () => {
  for (const format of ["legacy", "v0"]) {
    const input = fixture(format);
    const { sender, recipient, transactionId } = input.intent;
    const checked = verifyReplaySettlement(input);
    assert.ok(Object.isFrozen(checked));
    assert.deepEqual(checked, {
      kind: "sol-transfer",
      format,
      signatureScheme: "Ed25519",
      sender,
      recipient,
      transactionId,
      lamports: "1000000",
      feeLamports: "5000",
      payerDebitLamports: "1005000",
      recipientCreditLamports: "1000000",
    });
  }
});

test("snapshot of trusted intent is immutable, canonical and exact", () => {
  const { intent } = fixture();
  const saved = snapshotIntent(intent);
  intent.lamports = "1";
  assert.equal(saved.lamports, "1000000");
  assert.ok(Object.isFrozen(saved));
  for (const patch of [
    { transactionId: "x" },
    { transactionId: "2".repeat(65) },
    { transactionId: "F0".repeat(32) },
    { sender: saved.recipient },
    { recipient: "1".repeat(32) },
    { sender: "" },
    { lamports: 1 },
    { lamports: "001" },
    { lamports: "0" },
    { maxFeeLamports: "18446744073709551616" },
    { maxFeeLamports: "-1" },
    { maxFeeLamports: "0" },
    { verified: true },
  ])
    assert.throws(() => snapshotIntent({ ...saved, ...patch }));
  let read = false;
  const getter = {
    ...saved,
    get sender() {
      read = true;
      return saved.sender;
    },
  };
  assert.throws(() => snapshotIntent(getter));
  assert.equal(read, false);
});

test("replay must identify the exact block, data batch, entry, index and signed bytes", () => {
  const input = fixture();
  const changed = input.wire.slice();
  changed[1] ^= 1;
  for (const patch of [
    { genesisHash: address(10) },
    { blockId: address(10) },
    { slot: "1251" },
    { firstShredIndex: 0 },
    { entryIndex: 0 },
    { transactionIndex: 0 },
    { wire: changed },
    { wire: changed.subarray(0, 215) },
    { wire: [...input.wire] },
    { err: false },
    { err: undefined },
    { err: { InstructionError: [0, "InsufficientFunds"] } },
    { verified: true },
    { status: { Ok: null } },
    { feeLamports: "0" },
  ])
    assert.throws(() =>
      verifyReplaySettlement({
        ...input,
        execution: { ...input.execution, ...patch },
      }),
    );
  for (const patch of [
    { slot: "01" },
    { slot: 1250 },
    { slot: "18446744073709551616" },
    { genesisHash: "" },
    { blockId: "rpc" },
    { firstShredIndex: -1 },
    { entryIndex: 0.25 },
    { transactionIndex: 0x100000000 },
    { transactionIndex: -0 },
    { transactionIndex: "2" },
    { wire: new Uint8Array(1232) },
  ])
    assert.throws(() =>
      verifyReplaySettlement({
        ...input,
        ...patch,
        execution: { ...input.execution, ...patch },
      }),
    );
});

test("successful execution on a discarded path cannot settle", () => {
  const input = fixture();
  const { retained, ...withoutRetention } = input.execution;
  assert.equal(retained, true);
  assert.throws(() =>
    verifyReplaySettlement({ ...input, execution: withoutRetention }),
  );
  for (const value of [false, undefined, null, 1, "true", {}]) {
    assert.throws(
      () =>
        verifyReplaySettlement({
          ...input,
          execution: { ...withoutRetention, retained: value },
        }),
      /retain this exact transaction/,
    );
  }
});

test("approval pins the exact transaction ID, signer, amount, destination and fee cap", () => {
  const input = fixture();
  for (const patch of [
    { transactionId: fixture().intent.transactionId },
    { recipient: address(8) },
    { sender: address(9) },
    { lamports: "1000001" },
    { lamports: "999999" },
    { maxFeeLamports: "4999" },
  ])
    assert.throws(() =>
      verifyReplaySettlement({
        ...input,
        intent: { ...input.intent, ...patch },
      }),
    );
  // Both sources present identical bytes and an ID matching the corrupted
  // first signature. Signature verification must still reject the transaction.
  input.wire[1] ^= 1;
  input.execution.wire = input.wire.slice();
  input.intent.transactionId = bs58.encode(input.wire.subarray(1, 65));
  assert.throws(() => verifyReplaySettlement(input));
});

test("valid signatures on instructions beyond a single direct transfer cannot settle", () => {
  // Offsets are relative to the start of a version 0 message.
  for (const offset of [3, 69, 133, 134, 137, 139, 151]) {
    const input = fixture("v0", (message) => {
      message[offset] ^= 1;
    });
    assert.throws(() => verifyReplaySettlement(input));
  }
});

test("balance checks preserve u64 precision and include every account", () => {
  const input = fixture();
  const { execution } = input;
  execution.preBalances = ["18446744073709551615", "9007199254740992", "1"];
  execution.postBalances = ["18446744073708546615", "9007199255740992", "1"];
  assert.equal(verifyReplaySettlement(input).payerDebitLamports, "1005000");
  for (const [index, value] of [
    [0, "18446744073708546616"],
    [1, "9007199255740993"],
    [2, "0"],
    [1, 9007199255740992],
    [0, "18446744073709551616"],
    [2, "01"],
    [2, "+1"],
    [2, -1],
    [2, "1.00"],
  ]) {
    const postBalances = execution.postBalances.slice();
    postBalances[index] = value;
    assert.throws(() =>
      verifyReplaySettlement({
        ...input,
        execution: { ...execution, postBalances },
      }),
    );
  }
  let read = false;
  const getter = execution.preBalances.slice();
  Object.defineProperty(getter, 1, {
    get() {
      read = true;
      return "9007199254740992";
    },
  });
  for (const preBalances of [
    [],
    getter,
    execution.preBalances.slice(0, 2),
    [...execution.preBalances, "0"],
    [...execution.preBalances.slice(0, 2), ,],
    Object.assign(execution.preBalances.slice(), { verified: true }),
  ])
    assert.throws(() =>
      verifyReplaySettlement({
        ...input,
        execution: { ...execution, preBalances },
      }),
    );
  assert.equal(read, false);
});

test("recorded Edgenet migration and v2 transfer pass accounting only under their corresponding terms", () => {
  const sample = JSON.parse(
    readFileSync(
      new URL(
        "../examples/solana/edgenet-ml-dsa-transfer.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  for (const typed of [false, true]) {
    const { slot, transaction, meta } = typed
      ? sample.record
      : sample.migration;
    const target = {
      ...location,
      genesisHash: sample.genesisHash,
      slot: String(slot),
      wire: Buffer.from(transaction[0], "base64"),
    };
    const intent = {
      transactionId: typed ? sample.transactionId : sample.migrationId,
      sender: typed ? sample.sender : sample.source,
      recipient: typed ? sample.recipient : sample.sender,
      lamports: typed ? "1000000" : "2000000",
      maxFeeLamports: "10000",
    };
    const execution = {
      ...target,
      retained: true,
      err: meta.err,
      feeLamports: String(meta.fee),
      preBalances: meta.preBalances.map(String),
      postBalances: meta.postBalances.map(String),
    };
    const input = { ...target, intent, execution };
    const result = verifyReplaySettlement(input);
    assert.equal(result.format, typed ? "edgenet-v2" : "legacy");
    assert.equal(result.signatureScheme, typed ? "ML-DSA-44" : "Ed25519");
    assert.equal(result.recipientCreditLamports, intent.lamports);
    if (!typed) continue;
    for (const patch of [
      { recipient: address(9) },
      { sender: address(8) },
      { lamports: "1000001" },
      { transactionId: "ef".repeat(32) },
      { maxFeeLamports: "4999" },
    ])
      assert.throws(() =>
        verifyReplaySettlement({ ...input, intent: { ...intent, ...patch } }),
      );
    const genesisHash = address(8);
    assert.throws(() =>
      verifyReplaySettlement({
        ...input,
        genesisHash,
        execution: { ...execution, genesisHash },
      }),
    );
    assert.throws(() =>
      verifyReplaySettlement({
        ...input,
        execution: {
          ...execution,
          feeLamports: "5001",
          postBalances: ["994999", "1000000", "1"],
        },
      }),
    );
    target.wire[target.wire.length - 1] ^= 1;
    assert.throws(() => verifyReplaySettlement(input));
  }
});
