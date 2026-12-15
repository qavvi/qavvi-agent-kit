import test from "node:test";
import assert from "node:assert/strict";
import {
  createTransferMessage,
  normalizePolicy,
  reviewTransfer,
} from "../src/capsules/transfer.js";

// Independent bytes from @solana/web3.js 1.99.0 TransactionMessage with one
// SystemProgram.transfer({fromPubkey: sender, toPubkey: recipient, lamports: 250000000n}),
// compiled via compileToLegacyMessage() and compileToV0Message(). No live RPC.
const wire = {
  legacy:
    "AQABAxERERERERERERERERERERERERERERERERERERERERERIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzAQICAAEMAgAAAICy5g4AAAAA",
  v0: "gAEAAQMRERERERERERERERERERERERERERERERERERERERERESIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMzMwECAgABDAIAAACAsuYOAAAAAAA=",
};
const sender = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2";
const recipient = "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3";
const recentBlockhash = "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4";
const lamports = "250000000";
const transfer = { sender, recipient, recentBlockhash, lamports };
const genesisHash = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const policy = { genesisHash, sender, recipient, maxLamports: lamports };
const zero = "1".repeat(32);

for (const format of ["legacy", "v0"]) {
  const original = Buffer.from(wire[format], "base64");
  const prefix = format === "legacy" ? 0 : 1;
  test(
    format +
      " reproduces the Web3.js message and reviews a nonzero-offset byte view",
    () => {
      const message = createTransferMessage({ ...transfer, format });
      assert.deepEqual(message, Uint8Array.from(original));
      if (!prefix) assert.deepEqual(createTransferMessage(transfer), message);
      const view = Buffer.concat([
        Buffer.of(255),
        original,
        Buffer.of(0),
      ]).subarray(1, -1);
      const result = reviewTransfer(view, policy);
      assert.deepEqual(result, { ...transfer, format });
      assert.ok(Object.isFrozen(result));
      assert.equal(
        reviewTransfer(message, { ...policy, maxLamports: "250000001" })
          .lamports,
        lamports,
      );
      assert.throws(() =>
        reviewTransfer(message, { ...policy, maxLamports: "249999999" }),
      );
    },
  );

  test(
    format +
      " rejects altered accounts, permissions, instructions and noncanonical layout",
    () => {
      for (let i = 0; i < original.length; i++) {
        if (i >= prefix + 100 && i < prefix + 132) continue; // recent blockhash
        if (i >= prefix + 142 && i < prefix + 150) continue; // amount
        const changed = Uint8Array.from(original);
        changed[i] ^= 1;
        assert.throws(() => reviewTransfer(changed, policy), "byte " + i);
      }
      const extra = Buffer.concat([
        original.subarray(0, prefix + 150),
        original.subarray(prefix + 133),
      ]);
      extra[prefix + 132] = 2;
      const zeroHash = Buffer.from(original).fill(
        0,
        prefix + 100,
        prefix + 132,
      );
      const zeroAmount = Buffer.from(original).fill(
        0,
        prefix + 142,
        prefix + 150,
      );
      const unsignedTransaction = Buffer.concat([
        Buffer.of(1),
        Buffer.alloc(64),
        original,
      ]);
      for (const invalid of [
        extra,
        zeroHash,
        zeroAmount,
        unsignedTransaction,
        original.subarray(0, -1),
        Buffer.concat([original, Buffer.of(0)]),
        new Uint16Array(150),
        original.buffer,
        Array.from(original),
        wire[format],
        null,
      ])
        assert.throws(() => reviewTransfer(invalid, policy));
    },
  );
}

test("all supported clusters use full 32-byte base58 genesis hashes and a closed policy", () => {
  for (const genesisHash of [
    policy.genesisHash, // devnet
    "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d", // mainnet
    "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY", // testnet
    "1".repeat(31) + "2", // local synthetic hash with leading zeroes
  ]) {
    const input = { ...policy, genesisHash };
    const normalized = normalizePolicy(input);
    assert.ok(Object.isFrozen(normalized));
    assert.deepEqual(normalized, input);
    assert.notEqual(normalized, input);
    assert.throws(() =>
      normalizePolicy({ ...input, genesisHash: genesisHash.slice(0, 31) }),
    );
  }
  for (const bad of [
    {},
    null,
    Object.create(policy),
    { ...policy, extra: "unknown" },
    { ...policy, [Symbol()]: true },
    { ...policy, recipient: sender },
    {
      ...policy,
      get maxLamports() {
        return lamports;
      },
    },
    { ...policy, genesisHash: genesisHash.slice(0, 32) },
  ])
    assert.throws(() => normalizePolicy(bad));
});

test("rejects malformed keys and prevents transfers to the payer or System Program", () => {
  for (const bad of [
    undefined,
    42,
    zero,
    "1".repeat(31),
    "1".repeat(33),
    recentBlockhash + "1",
    "0" + recipient.slice(1),
    " " + sender,
    ["valid"],
  ]) {
    for (const key of ["sender", "recipient", "genesisHash"])
      assert.throws(() => normalizePolicy({ ...policy, [key]: bad }));
    for (const key of ["sender", "recipient", "recentBlockhash"])
      assert.throws(() => createTransferMessage({ ...transfer, [key]: bad }));
  }
  assert.throws(() =>
    createTransferMessage({ ...transfer, recipient: sender }),
  );
  assert.throws(() => createTransferMessage({ ...transfer, format: "v1" }));
});

test("requires canonical positive decimal lamports and preserves u64 precision", () => {
  for (const bad of [
    1,
    1n,
    null,
    "",
    "0",
    "01",
    "-1",
    "+1",
    "1.5",
    " 1",
    "1\n",
    "1e5",
    "18446744073709551616",
    "9".repeat(1000),
  ]) {
    assert.throws(() => normalizePolicy({ ...policy, maxLamports: bad }));
    assert.throws(() => createTransferMessage({ ...transfer, lamports: bad }));
  }
  for (const lamports of ["1", "9007199254740993", "18446744073709551615"]) {
    const message = createTransferMessage({ ...transfer, lamports });
    const result = reviewTransfer(message, {
      ...policy,
      maxLamports: lamports,
    });
    assert.equal(result.lamports, lamports);
  }
});
