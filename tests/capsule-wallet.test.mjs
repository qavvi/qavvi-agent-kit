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
  const preflight = checks(options, []);
  const rpc = preflight.rpc;
  preflight.rpc = (method, params) => {
    const response = rpc(method, params);
    if (method === "isBlockhashValid") {
      assert.equal(params[1].minContextSlot, 100);
      response.context.slot = 99;
    }
    return response;
  };
  await assert.rejects(signWithWallet({ ...options, preflight }), /slot/);
});

function checks(options, events) {
  let slot = 100;
  return {
    maxFeeLamports: "6000",
    simulate: true,
    allowDisclosure(review, details) {
      events.push("disclose");
      assert.deepEqual(review.policy, options.policy);
      assert.equal(review.preflight, undefined);
      assert.equal(Object.isFrozen(details), true);
      assert.deepEqual(details, { maxFeeLamports: "6000", simulate: true });
      return true;
    },
    rpc(method, params) {
      events.push(method);
      if (method === "getGenesisHash") return options.policy.genesisHash;
      const value = {
        isBlockhashValid: true,
        getFeeForMessage: 5000,
        simulateTransaction: {
          err: null,
          fee: 5000,
          logs: ["private RPC log"],
        },
      }[method];
      assert.notEqual(value, undefined);
      return { context: { slot: ++slot }, value };
    },
  };
}

test("fee and simulation use exact legacy or v0 bytes before confirmation and immediately before signing", async (t) => {
  for (const format of ["legacy", "v0"]) {
    const { options, events, calls } = await fixture(t, devnet, format);
    const original = options.message;
    const sent = [];
    const preflight = checks(options, events);
    const rpc = preflight.rpc;
    preflight.rpc = (method, params) => {
      sent.push({ method, params });
      return rpc(method, params);
    };
    const source = Buffer.from(original);
    const signed = await signWithWallet({
      ...options,
      message: source,
      preflight,
      confirm(review) {
        // Neither mutable application inputs nor a replaced callback can
        // change the bytes, policy or trusted endpoint on the second pass.
        source.fill(0);
        preflight.maxFeeLamports = "999999";
        preflight.simulate = false;
        preflight.rpc = () => assert.fail("replaced endpoint");
        assert.ok(Object.isFrozen(review) && Object.isFrozen(review.preflight));
        assert.deepEqual(review.preflight, {
          feeLamports: "5000",
          maxFeeLamports: "6000",
          simulated: true,
          slot: 103,
        });
        return options.confirm(review);
      },
    });
    const cycle = [
      "getGenesisHash",
      "isBlockhashValid",
      "getFeeForMessage",
      "simulateTransaction",
    ];
    assert.deepEqual(events, [
      "disclose",
      ...cycle,
      "confirm",
      "consume",
      ...cycle,
      "sign",
    ]);
    for (const [index, minContextSlot] of [
      [0, 0],
      [4, 103],
    ]) {
      assert.deepEqual(sent[index].params, []);
      const config = (slot) => ({
        commitment: "confirmed",
        minContextSlot: slot,
      });
      const slot = index === 0 ? 101 : 104;
      assert.deepEqual(sent[index + 1].params[1], config(minContextSlot));
      assert.equal(
        options.connection.isBlockhashValid(sent[index + 1].params[0]).value,
        true,
      );
      assert.deepEqual(sent[index + 2].params, [
        Buffer.from(original).toString("base64"),
        config(slot),
      ]);
      assert.deepEqual(sent[index + 3].params, [
        Buffer.from(calls[0].transaction).toString("base64"),
        {
          ...config(slot + 1),
          encoding: "base64",
          sigVerify: false,
          replaceRecentBlockhash: false,
        },
      ]);
    }
    assert.deepEqual(signed.subarray(65), original);
  }
});

test("preflight requires explicit disclosure and transaction approval, with simulation off by default", async (t) => {
  const { options, events } = await fixture(t);
  const preflight = checks(options, events);
  for (const patch of [
    { rpc: undefined },
    { simulate: 1 },
    { simulate: "false" },
    { simulate: undefined },
    { maxFeeLamports: "0" },
    { maxFeeLamports: "1.5" },
    { maxFeeLamports: 5000 },
    { maxFeeLamports: "18446744073709551616" },
    { allowDisclosure: false },
    { url: "https://untrusted.example" },
    { allowDisclosure: () => "yes" },
    { allowDisclosure: async () => false },
  ]) {
    await assert.rejects(
      signWithWallet({ ...options, preflight: { ...preflight, ...patch } }),
    );
  }
  await assert.rejects(
    signWithWallet({ ...options, preflight, message: new Uint8Array(30) }),
  );
  assert.deepEqual(events, []);
  delete preflight.simulate;
  preflight.maxFeeLamports = "5000";
  preflight.allowDisclosure = (_, details) => details.simulate === false;
  const params = {
    ...options,
    preflight,
    confirm: (review) => {
      assert.equal(review.preflight.simulated, false);
      return false;
    },
  };
  await assert.rejects(signWithWallet(params), /not approved/);
  const quote = ["getGenesisHash", "isBlockhashValid", "getFeeForMessage"];
  assert.deepEqual(events, quote);
  events.length = 0;
  await signWithWallet({ ...options, preflight });
  assert.deepEqual(events, [...quote, "confirm", "consume", ...quote, "sign"]);
});

test("preflight disclosure gates every connection and RPC call for SOL and SPL", async (t) => {
  for (const token of [false, true]) {
    const { options, calls, events } = await fixture(t, mainnet, "v0", token);
    const preflight = checks(options, events);
    const unexpected = t.mock.fn(() => assert.fail("Unapproved RPC access"));
    options.connection = {
      getGenesisHash: unexpected,
      isBlockhashValid: unexpected,
      getMultipleAccountsInfoAndContext: unexpected,
    };
    preflight.allowDisclosure = async (review) => {
      assert.deepEqual(review.policy, options.policy);
      events.push("deny");
      return false;
    };
    await assert.rejects(
      signWithWallet({ ...options, preflight, authorizeRpc: () => true }),
      /disclosure not approved/,
    );
    assert.equal(unexpected.mock.callCount(), 0);
    assert.deepEqual(events, ["deny"]);
    assert.deepEqual(calls, []);
  }
});

test("unexpected fee, stale RPC, replacement blockhash and failed simulation prevent approval", async (t) => {
  const { options, events } = await fixture(t);
  const preflight = checks(options, events);
  const rpc = preflight.rpc;
  const result = (value, slot = 110) => ({ context: { slot }, value });
  for (const [target, response] of [
    ["getGenesisHash", mainnet],
    ["isBlockhashValid", result(false)],
    ["isBlockhashValid", result(true, 0)],
    ...[null, 0, -1, 0.125, "5000", 6001, Number.MAX_SAFE_INTEGER + 1].map(
      (fee) => ["getFeeForMessage", result(fee)],
    ),
    ["getFeeForMessage", { value: 5000 }],
    ["getFeeForMessage", { ...result(5000), error: "private RPC error" }],
    ["getFeeForMessage", result(5000, 90)],
    ["simulateTransaction", result({ err: null, fee: 5000 }, 101)],
    ["simulateTransaction", result({ err: null, fee: 5000 }, 102.5)],
    ...[
      null,
      {},
      { fee: 5000 },
      { err: null },
      { err: null, fee: null },
      { err: null, fee: 4999 },
      { err: { InstructionError: [0, "private"] }, fee: 5000 },
      { err: null, fee: 5000, replacementBlockhash: { blockhash: address() } },
      { err: null, fee: 5000, unitsConsumed: -1 },
      { err: null, unitsConsumed: 0 },
      { err: null, fee: null, unitsConsumed: 150 },
      { err: null, fee: 5000, logs: { error: "private" } },
    ].map((value) => ["simulateTransaction", result(value)]),
  ]) {
    preflight.rpc = (method, params) =>
      method === target ? response : rpc(method, params);
    await assert.rejects(
      signWithWallet({ ...options, preflight }),
      (err) => !err.message.includes("private"),
    );
  }
  preflight.rpc = () => {
    throw Error("private provider detail");
  };
  await assert.rejects(
    signWithWallet({ ...options, preflight }),
    /^Error: Wallet preflight RPC failed\.$/,
  );
  assert.ok(
    !events.includes("confirm") &&
      !events.includes("consume") &&
      !events.includes("sign"),
  );
});

test("older RPCs omitting simulation fees must still return an independent quote and positive units", async (t) => {
  const { options, events } = await fixture(t);
  const preflight = checks(options, events);
  const rpc = preflight.rpc;
  preflight.rpc = (method, params) => {
    const result = rpc(method, params);
    if (method === "simulateTransaction") {
      result.value = {
        err: null,
        unitsConsumed: 150,
        replacementBlockhash: null,
      };
    }
    return result;
  };
  await signWithWallet({ ...options, preflight });
  assert.equal(
    events.filter((event) => event === "getFeeForMessage").length,
    2,
  );
  assert.equal(
    events.filter((event) => event === "simulateTransaction").length,
    2,
  );
  assert.equal(events.at(-1), "sign");
});

test("changed fees, stale state, expiry and failed simulations after claim never reach the wallet", async (t) => {
  const now = Date.now;
  let expired = false;
  t.mock.method(Date, "now", () => now() + (expired ? 120000 : 0));
  for (const [target, update, reason] of [
    [
      "getFeeForMessage",
      (r) => {
        r.value = 4999;
      },
      /fee changed/,
    ],
    [
      "getFeeForMessage",
      (r) => {
        r.value = 6001;
      },
      /limit/,
    ],
    [
      "isBlockhashValid",
      (r) => {
        r.context.slot = 102;
      },
      /slot/,
    ],
    [
      "simulateTransaction",
      (r) => {
        r.context.slot = 104;
      },
      /slot/,
    ],
    [
      "simulateTransaction",
      (r) => {
        r.value.err = "AccountNotFound";
      },
      /Simulation/,
    ],
    [
      "simulateTransaction",
      () => {
        expired = true;
      },
      /expired/,
    ],
  ]) {
    const { options, calls, events } = await fixture(t);
    const preflight = checks(options, events);
    const rpc = preflight.rpc;
    preflight.rpc = async (method, params) => {
      const response = rpc(method, params);
      if (events.includes("consume") && method === target) update(response);
      return response;
    };
    await assert.rejects(signWithWallet({ ...options, preflight }), reason);
    expired = false;
    assert.ok(events.includes("confirm") && events.includes("consume"));
    assert.equal(calls.length, 0);
    await assert.rejects(signWithWallet(options), /already used/);
  }
});
