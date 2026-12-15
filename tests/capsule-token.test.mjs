import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  createSolanaWorker,
  reviewSolanaTransaction,
  signReviewedTransfer,
} from "qavvi-agent-kit/solana";
import bs58 from "bs58";
import {
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
  normalizeTokenPolicy,
  createTokenTransferMessage,
  reviewTokenTransfer,
  assertTokenAccounts,
} from "../src/capsules/token.js";
import { encodeInstruction, parseInstruction } from "../src/capsules/wire.js";

// Deterministic fixtures from @solana/spl-token 0.4.15 createTransferCheckedInstruction
// and @solana/web3.js 1.99.0 TransactionMessage and Transaction.serializeMessage.
const sender = "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB";
const recipient = "2KW2XRd9kwqet15Aha2oK3tYvd3nWbTFH1MBiRAv1BE1";
const mint = "J2xccRtuG43drESLYznHhLhQkLTdfepcKYbiQ9BsJVaf";
const recentBlockhash = "5Z6Ay5NEcbg3xhopc522sBCRXQujkTiuDRnHGfQdcnSf";
const source = "HvNVbpYCEyjgL2YToW7fmyqFabxhWzBzcaKmgLsFY1Yz";
const destination = "7na9JdjZo2TjRkGxujEbuDDZpvnmuZTESVoGUGxptfKg";
const genesisHash = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const token2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const wrappedSol = "So11111111111111111111111111111111111111112";
const messages = {
  legacy:
    "AQACBepKbGPinFIKvvVQexMuxfmVR3auvr57kkIe6mkURtIs+2cTd0aebZksiievQXXnSFWv60FV5juVEekZyOllfndk0ruqkkieA5oWik9N95m4DlzKqFlPZrGFx7Iyu4iVGwbd9uHXZaGT2cvhRs7reawctIXtX1s3kTqM9YV+/wCp/RckOFqgx1tk+3jNYC+h2ZH96/drE8WO1wLqyDXp9hhDpy5xRAF2LfZraMJt+98mgqrsnyR07KRhPkJKD7r9PAEDBAEEAgAKDEDiAQAAAAAABg==",
  v0: "gAEAAgXqSmxj4pxSCr71UHsTLsX5lUd2rr6+e5JCHuppFEbSLPtnE3dGnm2ZLIonr0F150hVr+tBVeY7lRHpGcjpZX53ZNK7qpJIngOaFopPTfeZuA5cyqhZT2axhceyMruIlRsG3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8Aqf0XJDhaoMdbZPt4zWAvodmR/ev3axPFjtcC6sg16fYYQ6cucUQBdi32a2jCbfvfJoKq7J8kdOykYT5CSg+6/TwBAwQBBAIACgxA4gEAAAAAAAYA",
  transaction:
    "AQACBepKbGPinFIKvvVQexMuxfmVR3auvr57kkIe6mkURtIsZNK7qpJIngOaFopPTfeZuA5cyqhZT2axhceyMruIlRv7ZxN3Rp5tmSyKJ69BdedIVa/rQVXmO5UR6RnI6WV+d/0XJDhaoMdbZPt4zWAvodmR/ev3axPFjtcC6sg16fYYBt324ddloZPZy+FGzut5rBy0he1fWzeROoz1hX7/AKlDpy5xRAF2LfZraMJt+98mgqrsnyR07KRhPkJKD7r9PAEEBAIDAQAKDEDiAQAAAAAABg==",
};
const terms = {
  sender,
  recipient,
  mint,
  recentBlockhash,
  amount: "123456",
  decimals: 6,
};
const policy = {
  kind: "spl-transfer",
  sender,
  recipient,
  mint,
  decimals: 6,
  maxAmount: "123456",
  genesisHash,
};
const message = createTokenTransferMessage(terms);
const reviewed = reviewTokenTransfer(message, policy);

test("TransferChecked builder and reviewer match web3.js legacy and v0 fixtures", () => {
  assert.equal(associatedTokenAddress(sender, mint), source);
  assert.equal(associatedTokenAddress(recipient, mint), destination);
  for (const [key, data] of Object.entries(messages)) {
    const format = key === "v0" ? "v0" : "legacy";
    const bytes = Buffer.from(data, "base64");
    if (key !== "transaction")
      assert.deepEqual(
        createTokenTransferMessage({ ...terms, format }),
        Uint8Array.from(bytes),
      );
    const transfer = reviewTokenTransfer(bytes, policy);
    assert.ok(Object.isFrozen(transfer));
    assert.deepEqual(transfer, {
      kind: "spl-transfer",
      ...terms,
      format,
      source,
      destination,
    });
  }
});

test("token amount is an exact positive decimal u64 with a strict policy cap", () => {
  for (const amount of [
    0,
    1n,
    "0",
    "01",
    "1.2",
    "1e2",
    "-1",
    "18446744073709551616",
  ]) {
    assert.throws(() => createTokenTransferMessage({ ...terms, amount }));
    assert.throws(() => normalizeTokenPolicy({ ...policy, maxAmount: amount }));
  }
  const max = "18446744073709551615";
  const full = createTokenTransferMessage({ ...terms, amount: max });
  assert.equal(
    reviewTokenTransfer(full, { ...policy, maxAmount: max }).amount,
    max,
  );
  assert.throws(() => reviewTokenTransfer(full, policy));
  for (const change of [
    { kind: "spl" },
    { recipient: sender },
    { mint: sender },
    { sender: mint },
    { mint: "" },
    { extra: "unexpected" },
    { decimals: -1 },
    { decimals: 256 },
    { decimals: 0.5 },
    { decimals: "6" },
    { mint: wrappedSol },
  ])
    assert.throws(() => normalizeTokenPolicy({ ...policy, ...change }));
});

test("reject alternate programs, unchecked transfers, decimals, roles, accounts and extra instructions", () => {
  const ix = parseInstruction(message);
  const update = (i, v) =>
    ix.accounts.map((a, j) => (i === j ? { ...a, ...v } : a));
  const raw = [...ix.data];
  for (const change of [
    { program: token2022 },
    { data: Uint8Array.from([3, ...raw.slice(1)]) },
    { data: Uint8Array.from([...raw.slice(0, -1), 7]) },
    { data: Uint8Array.from([...raw, 0]) },
    { data: Uint8Array.from([12, 0, 0, 0, 0, 0, 0, 0, 0, 6]) },
    { accounts: update(1, { writable: true }) },
    { accounts: update(0, { writable: false }) },
    { accounts: update(1, { address: sender, signer: true, writable: true }) },
    { accounts: update(2, { address: recipient }) },
    { accounts: update(0, { address: recipient }) },
    { accounts: [...ix.accounts, ix.accounts[3]] },
  ])
    assert.throws(() =>
      reviewTokenTransfer(encodeInstruction({ ...ix, ...change }), policy),
    );
  for (const change of [
    { sender: recentBlockhash },
    { recipient: recentBlockhash },
    { mint: recentBlockhash },
  ])
    assert.throws(() => reviewTokenTransfer(message, { ...policy, ...change }));
  assert.throws(() =>
    reviewTokenTransfer(Uint8Array.from([...message, 0]), policy),
  );
  const extra = message.slice();
  extra[196] = 2;
  assert.throws(() => reviewTokenTransfer(extra, policy));
});

function states(transfer = reviewed) {
  const mintState = Buffer.alloc(82);
  mintState[44] = transfer.decimals;
  mintState[45] = 1;
  function account(authority, amount) {
    const data = Buffer.alloc(165);
    data.set(bs58.decode(transfer.mint), 0);
    data.set(bs58.decode(authority), 32);
    data.writeBigUInt64LE(amount, 64);
    data[108] = 1;
    if (transfer.mint === wrappedSol) {
      data[109] = 1;
      data.writeBigUInt64LE(2039280n, 113);
    }
    return data;
  }
  const data = [mintState, account(sender, 123456n), account(recipient, 0n)];
  return {
    context: { slot: 4 },
    value: data.map((data) => ({
      owner: { toBase58: () => TOKEN_PROGRAM_ID },
      data,
      executable: false,
    })),
  };
}

test("one confirmed snapshot checks mint, ATA ownership and balances, including wrapped SOL", async () => {
  for (const change of [{}, { mint: wrappedSol, decimals: 9 }]) {
    const transfer = reviewTokenTransfer(
      createTokenTransferMessage({ ...terms, ...change }),
      { ...policy, ...change },
    );
    let calls = 0;
    await assertTokenAccounts(transfer, {
      getMultipleAccountsInfoAndContext(keys, commitment) {
        calls++;
        assert.equal(commitment, "confirmed");
        assert.deepEqual(
          keys.map((k) => k.toBase58()),
          [transfer.mint, transfer.source, transfer.destination],
        );
        return states(transfer);
      },
    });
    assert.equal(calls, 1);
  }
});

test("missing state, wrong type, owner, frozen, delegated, insufficient or overflow balances fail closed", async () => {
  for (const change of [
    (r) => (r.context.slot = -1),
    (r) => r.value.pop(),
    (r) => (r.value[1] = null),
    (r) => (r.value[1].owner = token2022),
    (r) => (r.value[0].owner = token2022),
    (r) => (r.value[2].executable = true),
    (r) => (r.value[0].data = Buffer.alloc(83)),
    (r) => (r.value[1].data = Buffer.alloc(166)),
    (r) => r.value[0].data[44]++,
    (r) => (r.value[0].data[45] = 0),
    (r) => (r.value[0].data[0] = 2),
    (r) => (r.value[2].data[0] ^= 1),
    (r) => (r.value[1].data[32] ^= 1),
    (r) => (r.value[1].data[108] = 2),
    (r) => (r.value[2].data[108] = 0),
    (r) => (r.value[1].data[72] = 1),
    (r) => (r.value[1].data[121] = 1),
    (r) => (r.value[2].data[129] = 1),
    (r) => (r.value[1].data[109] = 1),
    (r) => r.value[1].data.writeBigUInt64LE(123455n, 64),
    (r) => r.value[2].data.writeBigUInt64LE(0xffff_ffff_ffff_ffffn, 64),
  ]) {
    const response = states();
    change(response);
    await assert.rejects(
      assertTokenAccounts(reviewed, {
        getMultipleAccountsInfoAndContext: () => response,
      }),
    );
  }
  await assert.rejects(
    assertTokenAccounts({ ...reviewed, source: recipient }, {}),
    /associated/,
  );
});

test("a signed SPL Capsule rechecks accounts after approval before handing the exact bytes to a wallet", async (t) => {
  const worker = await createSolanaWorker({ seed: randomBytes(32), policy });
  t.after(() => worker.close());
  const senderSeed = new Uint8Array(32).fill(7);
  for (const changed of ["none", "owner", "slot"]) {
    const input = {
      message,
      policy,
      challenge: randomBytes(32).toString("hex"),
      workerPin: worker.fingerprint,
    };
    const proof = await reviewSolanaTransaction({
      ...input,
      transport: worker,
    });
    const events = [];
    const accounts = states();
    const wallet = {
      ...input,
      ...proof,
      connection: {
        getGenesisHash: () => genesisHash,
        isBlockhashValid: (hash) => ({ value: hash === recentBlockhash }),
        getMultipleAccountsInfoAndContext() {
          events.push("read");
          return accounts;
        },
      },
      confirm({ transfer }) {
        assert.deepEqual(transfer, reviewed);
        events.push("confirm");
        if (changed === "owner") accounts.value[2].data[32] ^= 1;
        if (changed === "slot") accounts.context.slot--;
        return true;
      },
      consume(challenge) {
        events.push("consume");
        return challenge === input.challenge;
      },
      signTransaction(unsigned) {
        events.push("sign");
        assert.deepEqual(unsigned.subarray(65), message);
        unsigned.set(ed25519.sign(unsigned.subarray(65), senderSeed), 1);
        return unsigned;
      },
    };
    const altered = createTokenTransferMessage({ ...terms, amount: "123455" });
    await assert.rejects(
      signReviewedTransfer({ ...wallet, message: altered }),
      /differs/,
    );
    assert.deepEqual(events, []);
    if (changed !== "none") {
      await assert.rejects(
        signReviewedTransfer(wallet),
        changed === "slot" ? /older account snapshot/ : /authority changed/,
      );
      assert.deepEqual(events, ["read", "confirm", "read"]);
    } else {
      const signed = await signReviewedTransfer(wallet);
      assert.deepEqual(events, ["read", "confirm", "read", "consume", "sign"]);
      assert.ok(
        ed25519.verify(signed.subarray(1, 65), message, bs58.decode(sender)),
      );
    }
  }
});
