import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Socket } from "node:net";
import { beforeEach, test } from "node:test";
import { createTokenTransferMessage, createTransferMessage } from "qavvi-agent-kit/solana";
import { createMerchantReader } from "../examples/solana/merchant/reader.mjs";
import { fixture, selectFixture } from "../scripts/order-contention/fixtures.mjs";

// Only the hardware trust object is simulated. The two ordinary merchant
// entry points and their signature and balance checks run unchanged.
const fixtures = new URL("../scripts/order-contention/fixtures.mjs", import.meta.url);
const hook = registerHooks({
  resolve(name, context, next) {
    if (
      name === "./payment-trust.js" &&
      /\/capsules\/(payment|usdc)-settlement\.js$/.test(context.parentURL)
    )
      return { url: fixtures.href, shortCircuit: true };
    return next(name, context);
  },
});
const { createPaymentCorroborator } = await import("../examples/solana/merchant/corroborate.mjs");
hook.deregister();
const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const origin = "https://second.example";
const stop = (state) => ({ state, authorizesCredit: false });

beforeEach((t) => {
  const network = t.mock.method(Socket.prototype, "connect", () => {
    throw Error("Network disabled");
  });
  t.after(() => assert.equal(network.mock.callCount(), 0));
});

async function sample(t, asset) {
  const sol = asset === "SOL";
  const example = await fixture(
    {
      async create(input) {
        const { sender, recipient } = input;
        const terms = { sender, recipient, format: "v0", recentBlockhash: genesis };
        const message = sol
          ? createTransferMessage({ ...terms, lamports: input.lamports })
          : createTokenTransferMessage({ ...terms, mint, decimals: 6, amount: input.amount });
        return { payment: { message, challenge: "e".repeat(64) }, signBy: Date.now() + 60000 };
      },
    },
    sol ? 0 : 1,
    true,
  );
  const {
    pin,
    record,
    input: { review, signature },
  } = example.proof;
  selectFixture(pin);
  const payment = {
    review: structuredClone(review),
    expectedMessage: Uint8Array.from(Buffer.from(review.message, "base64")),
    expectedChallenge: review.challenge,
    expectedSignature: signature,
    sender: review.policy.sender,
    recipient: review.policy.recipient,
    ...(sol ? { lamports: review.policy.maxLamports } : { amount: review.policy.maxAmount }),
    maxFeeLamports: "12000",
  };
  const state = {
    first: structuredClone(record),
    second: structuredClone(record),
    firstGenesis: genesis,
    secondGenesis: genesis,
    calls: [],
  };
  const observed = {
    getGenesisHash: [],
    getTransaction: [
      signature,
      { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 },
    ],
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.method, "POST");
    const { id, jsonrpc, method, params } = JSON.parse(init.body);
    assert(Object.hasOwn(observed, method));
    assert.deepEqual(params, observed[method]);
    state.calls.push("primary-" + method);
    if (state.offline) throw Error("Simulated unavailable primary");
    return Response.json({
      id,
      jsonrpc,
      result: method === "getGenesisHash" ? state.firstGenesis : state.first,
    });
  });
  const read = async (method, params, options) => {
    state.calls.push("secondary-" + method);
    assert(Object.hasOwn(observed, method));
    assert.deepEqual(params, observed[method]);
    assert.deepEqual(Object.keys(options), ["signal"]);
    assert(options.signal instanceof AbortSignal);
    if (state.error) throw state.error;
    return method === "getGenesisHash" ? state.secondGenesis : state.second;
  };
  return {
    input: { asset, payment },
    state,
    read,
    record,
    verify: createPaymentCorroborator({ origin, read }),
  };
}

test("separate origin is required and no new public verifier is exported", async () => {
  for (const value of [
    "http://second.example",
    "https://api.mainnet.solana.com",
    "https://api.mainnet-beta.solana.com.",
    "https://api.mainnet.solana.com..",
    "https://user:secret@second.example",
    "https://second.example/?auth=hidden",
  ]) {
    assert.throws(() => createPaymentCorroborator({ origin: value, read() {} }), {
      message: "Configure a separate HTTPS mainnet reader on the server.",
    });
  }
  const api = await import("qavvi-agent-kit/solana/settlement");
  assert.deepEqual(Object.keys(api).sort(), [
    "verifyDevnetSettlement",
    "verifyDevnetSwapSettlement",
    "verifyMainnetSettlement",
  ]);
});

for (const asset of ["SOL", "USDC"]) {
  test(
    asset + " reads only the genesis and public signature via the reference transport",
    async (t) => {
      const { input, read, state, record } = await sample(t, asset);
      const endpoint = origin + "/mainnet?key=offline-only";
      const reader = createMerchantReader({
        endpoint,
        async fetcher(url, init) {
          assert.equal(url, endpoint);
          const { jsonrpc, id, method, params } = JSON.parse(init.body);
          assert.equal(jsonrpc, "2.0");
          const result = await read(method, params, { signal: init.signal });
          return Response.json({ jsonrpc, id, result });
        },
      });
      const verify = createPaymentCorroborator(reader);
      assert.deepEqual(await verify(input), {
        state: "matched",
        asset,
        slot: record.slot,
        feeLamports: String(record.meta.fee),
        authorizesCredit: false,
      });
      assert.deepEqual(state.calls, [
        "primary-getGenesisHash",
        "primary-getTransaction",
        "secondary-getGenesisHash",
        "secondary-getTransaction",
      ]);
    },
  );

  test(
    asset + " checks identical finalized wires and movements before returning a bounded report",
    async (t) => {
      const { input, state, record, verify } = await sample(t, asset);
      // Account order in the token metadata is irrelevant. The signed index wins.
      if (asset === "USDC") state.second.meta.postTokenBalances.reverse();
      const work = verify(input);
      input.payment.expectedMessage.fill(0);
      input.payment.review.message = "";
      input.payment.recipient = "changed";
      const result = await work;
      assert.deepEqual(result, {
        state: "matched",
        asset,
        slot: record.slot,
        feeLamports: String(record.meta.fee),
        authorizesCredit: false,
      });
      assert(Object.isFrozen(result));
      assert.deepEqual(state.calls, [
        "primary-getGenesisHash",
        "primary-getTransaction",
        "secondary-getGenesisHash",
        "secondary-getTransaction",
      ]);
    },
  );

  test(
    asset + " rejects failed checkout binding or primary evidence before any secondary read",
    async (t) => {
      const { input, state, verify } = await sample(t, asset);
      for (const patch of [
        { expectedChallenge: "c".repeat(64) },
        { expectedSignature: "wrong" },
        { recipient: input.payment.sender },
        { reader: "https://untrusted.invalid" },
        { [asset === "SOL" ? "lamports" : "amount"]: "99" },
        { review: { ...input.payment.review, opening: "c".repeat(64) } },
      ]) {
        assert.deepEqual(
          await verify({ asset, payment: { ...input.payment, ...patch } }),
          stop("primary_unverified"),
        );
      }
      assert.deepEqual(state.calls, []);
      state.firstGenesis = "wrong";
      assert.deepEqual(await verify(input), stop("primary_unverified"));
      assert.deepEqual(state.calls.splice(0), ["primary-getGenesisHash"]);
      state.firstGenesis = genesis;
      state.first = null;
      assert.deepEqual(await verify(input), stop("primary_unverified"));
      assert.deepEqual(state.calls.splice(0), ["primary-getGenesisHash", "primary-getTransaction"]);
      state.offline = true;
      assert.deepEqual(await verify(input), stop("primary_unverified"));
      assert.deepEqual(state.calls, ["primary-getGenesisHash"]);
    },
  );

  test(
    asset + " rejects mismatched chain, slot, fee, signed wire, execution and account changes",
    async (t) => {
      const { input, state, verify, record } = await sample(t, asset);
      state.secondGenesis = "wrong";
      assert.deepEqual(await verify(input), stop("disagreement"));
      assert.deepEqual(state.calls.splice(0), [
        "primary-getGenesisHash",
        "primary-getTransaction",
        "secondary-getGenesisHash",
      ]);
      state.secondGenesis = genesis;
      const changes = [
        (r) => r.slot++,
        (r) => (r.version = "legacy"),
        (r) => (r.transaction[0] = "other"),
        (r) => (r.meta.err = { InstructionError: [0, "Custom"] }),
        (r) => (r.meta.innerInstructions = [{ index: 0 }]),
        (r) => r.meta.loadedAddresses.writable.push(input.payment.sender),
        (r) => r.meta.postBalances[1]--,
        // This alternate fee stays under the merchant cap and conserves SOL.
        // A separate valid execution still cannot disagree on the fee.
        (r) => {
          r.meta.fee++;
          r.meta.postBalances[0]--;
        },
      ];
      if (asset === "USDC")
        changes.push(
          (r) => (r.meta.postTokenBalances[1].uiTokenAmount.amount = "1"),
          (r) => (r.meta.preTokenBalances[0].owner = input.payment.recipient),
          (r) => (r.meta.preTokenBalances[0].mint = input.payment.sender),
          (r) => (r.meta.postTokenBalances[0].accountIndex = 2),
          (r) => (r.meta.postTokenBalances[0].uiTokenAmount.decimals = 9),
        );
      for (const change of changes) {
        state.second = structuredClone(record);
        change(state.second);
        assert.deepEqual(await verify(input), stop("disagreement"));
        assert.deepEqual(state.calls.splice(0), [
          "primary-getGenesisHash",
          "primary-getTransaction",
          "secondary-getGenesisHash",
          "secondary-getTransaction",
        ]);
      }
    },
  );

  test(
    asset + " withholds agreement on missing records and masks secondary errors without retry",
    async (t) => {
      const { input, state, verify } = await sample(t, asset);
      state.second = null;
      assert.deepEqual(await verify(input), stop("secondary_unavailable"));
      assert.deepEqual(state.calls.splice(0), [
        "primary-getGenesisHash",
        "primary-getTransaction",
        "secondary-getGenesisHash",
        "secondary-getTransaction",
      ]);
      state.error = Error(JSON.stringify(input.payment.review));
      assert.deepEqual(await verify(input), stop("secondary_unavailable"));
      assert.deepEqual(state.calls, [
        "primary-getGenesisHash",
        "primary-getTransaction",
        "secondary-getGenesisHash",
      ]);
    },
  );
}

test("a stalled corroborating reader stops once and receives cancellation", async (t) => {
  const { input } = await sample(t, "SOL");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  let reads = 0;
  const verify = createPaymentCorroborator({
    origin,
    read: async (method, params, { signal }) => {
      reads++;
      started.resolve(signal);
      return new Promise(() => {});
    },
  });
  const result = verify(input);
  const signal = await started.promise;
  t.mock.timers.tick(10001);
  assert.deepEqual(await result, stop("secondary_unavailable"));
  assert(signal.aborted);
  assert.equal(reads, 1);
});
