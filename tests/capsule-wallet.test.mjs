import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createTransferMessage,
  createTokenTransferMessage,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { signWithWallet } from "../src/capsules/wallet.js";

const devnet = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const testnet = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const featureName = "solana:signTransaction";
const solanaChains = ["solana:mainnet", "solana:devnet", "solana:testnet"];
const address = () => bs58.encode(randomBytes(32));

async function fixture(t, genesisHash = devnet, format = "v0", token = false) {
  const seed = randomBytes(32);
  t.after(() => seed.fill(0));
  const publicKey = ed25519.getPublicKey(seed);
  const sender = bs58.encode(publicKey);
  const recipient = address();
  const recentBlockhash = address();
  const policy = token
    ? {
        kind: "spl-transfer",
        genesisHash,
        sender,
        recipient,
        mint: address(),
        decimals: 6,
        maxAmount: "99",
      }
    : { genesisHash, sender, recipient, maxLamports: "99" };
  const message = token
    ? createTokenTransferMessage({
        ...policy,
        recentBlockhash,
        format,
        amount: "14",
      })
    : createTransferMessage({
        ...policy,
        recentBlockhash,
        format,
        lamports: "14",
      });
  const worker = await createSolanaWorker({ seed: randomBytes(32), policy });
  t.after(() => worker.close());
  const request = {
    policy,
    message,
    workerPin: worker.fingerprint,
    challenge: randomBytes(32).toString("hex"),
  };
  const proof = await reviewSolanaTransaction({
    ...request,
    transport: worker,
  });
  const account = {
    publicKey,
    address: sender,
    chains: solanaChains.slice(),
    features: [featureName],
  };
  const calls = [];
  const events = [];
  const signer = {
    version: "1.0.0",
    supportedTransactionVersions: [format === "legacy" ? "legacy" : 0],
    async signTransaction(...inputs) {
      assert.equal(this, signer);
      assert.equal(inputs.length, 1);
      const [input] = inputs;
      assert.equal(input.account, account);
      assert.deepEqual(input.transaction.subarray(65), message);
      assert.deepEqual(
        input.transaction.subarray(0, 65),
        Uint8Array.from([1, ...new Uint8Array(64)]),
      );
      calls.push(input);
      events.push("sign");
      const signedTransaction = input.transaction.slice();
      signedTransaction.set(ed25519.sign(message, seed), 1);
      return [{ signedTransaction }];
    },
  };
  const forbidden = () =>
    assert.fail("No connect, alternate signer or broadcast permitted");
  const wallet = {
    version: "1.0.0",
    features: {
      [featureName]: signer,
      "standard:connect": { connect: forbidden },
      "solana:signAndSendTransaction": { signAndSendTransaction: forbidden },
    },
    chains: solanaChains.slice(),
    // A multi-account wallet can have a different account listed first.
    accounts: [{ ...account, address: address() }, account],
  };
  let used = false;
  const options = {
    ...request,
    ...proof,
    wallet,
    account,
    connection: {
      getGenesisHash: () => genesisHash,
      isBlockhashValid: (hash) => ({ value: hash === recentBlockhash }),
      sendRawTransaction: forbidden,
    },
    signTransaction: forbidden,
    confirm(review) {
      events.push("confirm");
      assert.deepEqual(review.policy, policy);
      return true;
    },
    consume(id, expires) {
      events.push("consume");
      if (
        used ||
        id !== request.challenge ||
        expires !== proof.capsule.evidence.receipt.expiresAt
      )
        return false;
      used = true;
      return true;
    },
  };
  return { options, calls, events, signer };
}

test("one Wallet Standard call signs only the reviewed bytes on the pinned public cluster", async (t) => {
  for (const [hash, chain, format] of [
    [mainnet, "solana:mainnet", "legacy"],
    [devnet, "solana:devnet", "v0"],
    [testnet, "solana:testnet", "legacy"],
  ]) {
    const { options, calls, events } = await fixture(t, hash, format);
    const signed = await signWithWallet({
      ...options,
      chain: "solana:localnet",
    });
    assert.deepEqual(events, ["confirm", "consume", "sign"]);
    assert.equal(calls[0].chain, chain);
    assert.deepEqual(signed.subarray(65), options.message);
    assert.ok(
      ed25519.verify(
        signed.subarray(1, 65),
        options.message,
        options.account.publicKey,
      ),
    );
    await assert.rejects(signWithWallet(options), /already used/);
    assert.equal(calls.length, 1);
  }
});

test("wrong accounts, unsupported features, formats or chains never prompt for approval", async (t) => {
  const { options, events, signer } = await fixture(t);
  const { wallet, account } = options;
  const without = {
    "solana:signAndSendTransaction":
      wallet.features["solana:signAndSendTransaction"],
  };
  for (const patch of [
    { account: { ...account } },
    { wallet: { ...wallet, accounts: [] } },
    { wallet: { ...wallet, version: "2.0.0" } },
    { wallet: { ...wallet, chains: ["solana:testnet"] } },
    { wallet: { ...wallet, features: without } },
    { policy: { ...options.policy, genesisHash: address() } },
    { connection: { ...options.connection, getGenesisHash: () => mainnet } },
    { verifyHardware: async () => true },
    { confirm: undefined },
    { consume: undefined },
  ])
    await assert.rejects(signWithWallet({ ...options, ...patch }));
  for (const patch of [
    { address: address() },
    { publicKey: randomBytes(32) },
    { publicKey: [...account.publicKey] },
    { features: [] },
    { chains: ["solana:mainnet"] },
  ]) {
    const selected = { ...account, ...patch };
    await assert.rejects(
      signWithWallet({
        ...options,
        account: selected,
        wallet: { ...wallet, accounts: [selected] },
      }),
    );
  }
  for (const patch of [
    { version: "2.0.0" },
    { supportedTransactionVersions: ["legacy", "v0"] },
    { signTransaction: undefined },
  ]) {
    const features = { [featureName]: { ...signer, ...patch } };
    await assert.rejects(
      signWithWallet({ ...options, wallet: { ...wallet, features } }),
    );
  }
  assert.deepEqual(events, []);
});

test("selection and signing capability must survive approval and an asynchronous claim", async (t) => {
  for (const mutate of [
    ({ wallet, account }) => (wallet.accounts = [{ ...account }]),
    ({ account }) => account.publicKey.fill(0),
    ({ account }) => (account.features = []),
    ({ wallet }) => (wallet.chains = []),
    ({ wallet }) =>
      (wallet.features[featureName].supportedTransactionVersions = ["legacy"]),
    ({ wallet }) =>
      (wallet.features[featureName].signTransaction = () =>
        assert.fail("replaced signer")),
  ]) {
    const { options, events } = await fixture(t);
    await assert.rejects(
      signWithWallet({
        ...options,
        async consume(...args) {
          const accepted = await options.consume(...args);
          mutate(options);
          return accepted;
        },
      }),
      /Wallet|authorized/,
    );
    assert.deepEqual(events, ["confirm", "consume"]);
  }
  const { options, events } = await fixture(t);
  await assert.rejects(
    signWithWallet({ ...options, confirm: () => false }),
    /not approved/,
  );
  await assert.rejects(
    signWithWallet({
      ...options,
      confirm(review) {
        options.wallet.accounts = [];
        return options.confirm(review);
      },
    }),
    /authorized/,
  );
  assert.deepEqual(events, ["confirm"]);
});

test("a refused or malformed wallet reply is terminal and cannot be replayed", async (t) => {
  for (const [reply, reason] of [
    [
      () => {
        throw Error("user declined");
      },
      /user declined/,
    ],
    [() => [], /exactly one/],
    [(outputs) => [...outputs, ...outputs], /exactly one/],
    [() => [{ signedTransaction: "wrong" }], /Invalid signed transaction/],
    [
      ([{ signedTransaction }]) => {
        signedTransaction[1] ^= 1;
        return [{ signedTransaction }];
      },
      /Invalid wallet signature/,
    ],
    [
      ([{ signedTransaction }]) => {
        signedTransaction[68] ^= 1;
        return [{ signedTransaction }];
      },
      /changed/,
    ],
  ]) {
    const { options, calls, signer } = await fixture(t);
    const original = signer.signTransaction;
    signer.signTransaction = async function (...args) {
      return reply(await original.apply(this, args));
    };
    await assert.rejects(signWithWallet(options), reason);
    await assert.rejects(signWithWallet(options), /already used/);
    assert.equal(calls.length, 1);
  }
});

test("a classic SPL transfer must pass both trusted account checks before a wallet sees it", async (t) => {
  const { options, events } = await fixture(t, devnet, "v0", true);
  const { sender, recipient, mint } = options.policy;
  const tokenAccount = (owner) => {
    const data = Buffer.alloc(165);
    data.set(bs58.decode(mint));
    data.set(bs58.decode(owner), 32);
    data.writeBigUInt64LE(100n, 64);
    data[108] = 1;
    return data;
  };
  const state = Buffer.alloc(82);
  state[44] = 6;
  state[45] = 1;
  options.connection.getMultipleAccountsInfoAndContext = () => {
    events.push("accounts");
    return {
      context: { slot: 100 },
      value: [state, tokenAccount(sender), tokenAccount(recipient)].map(
        (data) => ({
          owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          data,
          executable: false,
        }),
      ),
    };
  };
  const signed = await signWithWallet(options);
  assert.deepEqual(signed.subarray(65), options.message);
  assert.deepEqual(events, [
    "accounts",
    "confirm",
    "accounts",
    "consume",
    "sign",
  ]);
});
