import assert from "node:assert/strict";
import { test } from "node:test";
import { devnetSwapQuote } from "../src/devnet-swap-quote.mjs";
import bs58 from "bs58";
import {
  getDevnetPoolQuote,
  quoteDevnetSwap,
  assertFreshDevnetQuote,
} from "../src/capsules/quote.js";
import { reviewSwap, assertSwapAccounts } from "../src/capsules/swap.js";
import {
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
} from "../src/capsules/token.js";

// Public devnet pool identifiers, synthetic balances. No RPC or wallet needed.
const params = {
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  pool: "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi",
  ammConfig: "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  inputDecimals: 9,
  outputDecimals: 6,
  amountIn: "100000",
  slippageBps: 50,
};
const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const program = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const observation = "CvAn1Ux7rgyNt5WJSZ7GSHm8h8LpJ9kZBxZ6qh1m3tM";
const vault0 = "27BrJmur5Yyr3sdy3tahMEgmxHHfL37rZrbgG6UVDLWj";
const vault1 = "8DqEa86tbnLEg77DbkK59aEwobuGG9oDg7A3gZbq8yYd";
const blockhash = "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4";
const source = associatedTokenAddress(params.sender, params.inputMint);
const destination = associatedTokenAddress(params.sender, params.outputMint);
const publicAccounts = [
  params.pool,
  params.ammConfig,
  observation,
  params.inputMint,
  params.outputMint,
  vault0,
  vault1,
].sort();

function rpc() {
  const accounts = new Map();
  function account(key, owner, len) {
    const data = Buffer.alloc(len);
    accounts.set(key, { owner, data, executable: false });
    return data;
  }
  const { pool, ammConfig, inputMint, outputMint, sender } = params;
  const state = account(pool, program, 637);
  state.set([247, 237, 227, 245, 215, 195, 222, 70]);
  for (const [i, key] of [
    [8, ammConfig],
    [72, vault0],
    [104, vault1],
    [168, inputMint],
    [200, outputMint],
    [232, TOKEN_PROGRAM_ID],
    [264, TOKEN_PROGRAM_ID],
    [296, observation],
  ])
    state.set(bs58.decode(key), i);
  state.set([255, 0, 9, 9, 6], 328);
  state.writeBigUInt64LE(1_000_000n, 333);
  for (const offset of [341, 357, 397]) {
    state.writeBigUInt64LE(1_000_000n, offset);
    state.writeBigUInt64LE(2_000_000n, offset + 8);
  }
  const config = account(ammConfig, program, 236);
  config.set([218, 244, 33, 104, 203, 203, 43, 111, 253]);
  config.writeBigUInt64LE(2500n, 12);
  const oracle = account(observation, program, 4075);
  oracle.set([122, 174, 197, 53, 129, 9, 165, 132]);
  oracle.set(bs58.decode(pool), 11);
  account(inputMint, TOKEN_PROGRAM_ID, 82).set([9, 1], 44);
  account(outputMint, TOKEN_PROGRAM_ID, 82).set([6, 1], 44);

  function token(key, mint, owner, balance) {
    const data = account(key, TOKEN_PROGRAM_ID, 165);
    data.set(bs58.decode(mint));
    data.set(bs58.decode(owner), 32);
    data.writeBigUInt64LE(balance, 64);
    data[108] = 1;
    if (mint === inputMint) {
      data[109] = 1;
      data.writeBigUInt64LE(2039280n, 113);
    }
  }
  const authority = "CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq";
  token(source, inputMint, sender, 10_000_000n);
  token(destination, outputMint, sender, 100_000_000n);
  token(vault0, inputMint, authority, 1_003_000_000n);
  token(vault1, outputMint, authority, 2_006_000_000n);

  const calls = [];
  const connection = {
    getGenesisHash: () => genesis,
    getMultipleAccountsInfoAndContext(keys, commitment) {
      assert.equal(commitment, "confirmed");
      const list = keys.map((k) => k.toBase58());
      calls.push(list);
      return {
        context: { slot: calls.length === 1 ? 100 : 104 },
        value: list.map((k) => accounts.get(k) ?? null),
      };
    },
    getLatestBlockhashAndContext(config) {
      assert.deepEqual(config, {
        commitment: "confirmed",
        minContextSlot: 100,
      });
      return {
        context: { slot: 101 },
        value: { blockhash, lastValidBlockHeight: 999999 },
      };
    },
    isBlockhashValid(hash, config) {
      assert.equal(hash, blockhash);
      assert.deepEqual(config, {
        commitment: "confirmed",
        minContextSlot: 104,
      });
      return { context: { slot: 105 }, value: true };
    },
  };
  return { accounts, calls, connection, state, config };
}

test("a quote uses one confirmed pool slot, excludes accrued fees and omits wallet accounts", async () => {
  const { calls, connection } = rpc();
  const quote = await quoteDevnetSwap({ ...params, connection });
  assert.deepEqual(calls, [publicAccounts]);
  assert.equal(quote.feeAmount, "250");
  assert.equal(quote.expectedAmountOut, "199480");
  assert.equal(quote.minimumAmountOut, "198483");
  assert.equal(quote.policy.minAmountOut, quote.minimumAmountOut);
  assert.equal(quote.policy.maxAmountIn, params.amountIn);
  assert.equal(quote.policy.genesisHash, genesis);
  assert.equal(quote.swap.recentBlockhash, blockhash);
  assert.equal(quote.swap.minimumAmountOut, quote.minimumAmountOut);
  assert.equal(quote.swap.amountIn, params.amountIn);
  assert.equal(quote.lastValidBlockHeight, 999999);
  assert.equal(quote.blockSlot, 101);
  assert.deepEqual(reviewSwap(quote.message, quote.policy), quote.swap);
  await assertFreshDevnetQuote(quote, connection);
  assert.deepEqual(calls[1].slice(-2), [source, destination]);
  await assertSwapAccounts(quote.swap, connection);
});

test("a target can tighten the signed minimum but never loosen slippage", async () => {
  for (const [targetAmountOut, floor] of [
    ["1", "198483"],
    ["198483", "198483"],
    ["199100", "199100"],
    ["199480", "199480"],
  ]) {
    const { connection } = rpc();
    const quote = await quoteDevnetSwap({
      ...params,
      connection,
      targetAmountOut,
    });
    assert.equal(quote.expectedAmountOut, "199480");
    assert.equal(quote.minimumAmountOut, floor);
    assert.equal(quote.policy.minAmountOut, floor);
    assert.equal(
      reviewSwap(quote.message, quote.policy).minimumAmountOut,
      floor,
    );
    await assertFreshDevnetQuote(quote, connection);
  }
});

test("invalid targets fail before any RPC and unreachable targets never request a blockhash", async (t) => {
  const { connection, calls } = rpc();
  const network = t.mock.method(connection, "getGenesisHash");
  const block = t.mock.method(connection, "getLatestBlockhashAndContext");
  for (const targetAmountOut of [
    "",
    "0",
    "01",
    "-1",
    "1.0",
    "1e3",
    " 1",
    "18446744073709551616",
    1,
    1n,
    null,
  ]) {
    await assert.rejects(
      quoteDevnetSwap({ ...params, connection, targetAmountOut }),
      /positive decimal u64/,
    );
  }
  assert.equal(network.mock.callCount(), 0);
  for (const targetAmountOut of ["199481", "18446744073709551615"]) {
    await assert.rejects(
      quoteDevnetSwap({ ...params, connection, targetAmountOut }),
      { code: "QAVVI_TARGET_NOT_MET" },
    );
  }
  assert.equal(block.mock.callCount(), 0);
  assert.equal(calls.length, 2);
  assert.ok(
    calls.every(
      (keys) => !keys.includes(source) && !keys.includes(destination),
    ),
  );
});

test("pool drift inside slippage still fails a tighter target at pre-signing", async () => {
  const { connection, accounts } = rpc();
  const quote = await quoteDevnetSwap({
    ...params,
    connection,
    targetAmountOut: "199100",
  });
  // The new output is 198781, above the original 198483 slippage floor.
  accounts.get(vault1).data.writeBigUInt64LE(1_999_000_000n, 64);
  await assert.rejects(assertFreshDevnetQuote(quote, connection), /minimum/);
});

test("reverse direction and tiny trades preserve integer fee and slippage bounds", async () => {
  const { connection } = rpc();
  const quote = await quoteDevnetSwap({
    ...params,
    connection,
    amountIn: "100001",
    inputMint: params.outputMint,
    inputDecimals: 6,
    outputMint: params.inputMint,
    outputDecimals: 9,
  });
  assert.equal(quote.feeAmount, "251");
  assert.equal(quote.expectedAmountOut, "49872");
  assert.equal(quote.minimumAmountOut, "49623");
  await assertFreshDevnetQuote(quote, connection);
  await assertSwapAccounts(quote.swap, connection);
  const tiny = await quoteDevnetSwap({
    ...params,
    amountIn: "2",
    connection: rpc().connection,
  });
  assert.equal(tiny.minimumAmountOut, "1");
  await assert.rejects(
    quoteDevnetSwap({ ...params, amountIn: "1", connection: rpc().connection }),
    /too small/,
  );
});

test("quote rejects wrong networks, stale blockhash slots, invalid amounts and elevated slippage", async () => {
  for (const patch of [
    {
      connection: {
        ...rpc().connection,
        getGenesisHash: () => "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
      },
    },
    {
      connection: {
        ...rpc().connection,
        getLatestBlockhashAndContext: () => ({
          context: { slot: 99 },
          value: { blockhash, lastValidBlockHeight: 42 },
        }),
      },
    },
    { pool: params.ammConfig },
    { amountIn: "0" },
    { amountIn: "18446744073709551616" },
    { slippageBps: 501 },
    { slippageBps: 1.5 },
    { slippageBps: -1 },
    { expectedFeeRatePpm: 2499 },
  ])
    await assert.rejects(
      quoteDevnetSwap({ ...params, connection: rpc().connection, ...patch }),
    );
});

test("quote fails closed on conflicting pool, vault, mint, fee, status or liquidity state", async () => {
  for (const alter of [
    ({ state }) => (state[329] = 4),
    ({ state }) => (state[390] = 1),
    ({ state }) => (state[72] ^= 1),
    ({ config }) => (config[8] ^= 1),
    ({ accounts }) => (accounts.get(observation).data[11] ^= 1),
    ({ accounts }) => (accounts.get(vault0).data[32] ^= 1),
    ({ accounts }) =>
      accounts.get(vault1).data.writeBigUInt64LE(6_000_000n, 64),
    ({ accounts }) => (accounts.get(params.inputMint).data[44] ^= 1),
    ({ accounts }) => (accounts.get(params.outputMint).owner = program),
  ]) {
    const state = rpc();
    alter(state);
    await assert.rejects(
      quoteDevnetSwap({ ...params, connection: state.connection }),
    );
  }
});

test("pre-signing rejects depleted or missing ATAs, stale state, no-longer-achievable output and fee changes", async () => {
  for (const alter of [
    ({ accounts }) => accounts.delete(destination),
    ({ accounts }) => accounts.get(source).data.writeBigUInt64LE(1n, 64),
    ({ accounts }) =>
      accounts.get(vault1).data.writeBigUInt64LE(1_800_000_000n, 64),
    ({ config }) => config.writeBigUInt64LE(2501n, 12),
    ({ connection }) => (connection.getGenesisHash = () => "other"),
    ({ connection }) =>
      (connection.isBlockhashValid = () => ({
        context: { slot: 105 },
        value: false,
      })),
    ({ connection }) =>
      (connection.isBlockhashValid = () => ({
        context: { slot: 99 },
        value: true,
      })),
    ({ calls }) => (calls.length = 0),
  ]) {
    const state = rpc();
    const q = await quoteDevnetSwap({
      ...params,
      connection: state.connection,
    });
    alter(state);
    await assert.rejects(assertFreshDevnetQuote(q, state.connection));
  }
});

test("expired, replaced or mutated quotes cannot be used at approval", async (t) => {
  const { connection } = rpc();
  const quote = await quoteDevnetSwap({ ...params, connection });
  await assert.rejects(
    assertFreshDevnetQuote(
      { ...quote, expiresAt: Number.MAX_SAFE_INTEGER },
      connection,
    ),
    /expired/,
  );
  quote.message[5] ^= 1;
  await assert.rejects(
    assertFreshDevnetQuote(quote, connection),
    /bytes changed/,
  );
  quote.message[5] ^= 1;
  t.mock.method(Date, "now", () => quote.expiresAt);
  await assert.rejects(assertFreshDevnetQuote(quote, connection), /expired/);
});

test("public preview matches the trader quote in both directions without requesting a transaction", async () => {
  for (const direction of ["WSOL-USDC", "USDC-WSOL"]) {
    const { connection, calls } = rpc();
    const preview = await getDevnetPoolQuote({
      connection: {
        getGenesisHash: connection.getGenesisHash,
        getMultipleAccountsInfoAndContext:
          connection.getMultipleAccountsInfoAndContext,
      },
      direction,
      amountIn: params.amountIn,
      slippageBps: params.slippageBps,
    });
    const order = rpc();
    const trader = await quoteDevnetSwap({
      ...params,
      ...(direction === "USDC-WSOL"
        ? {
            inputMint: params.outputMint,
            outputMint: params.inputMint,
            inputDecimals: 6,
            outputDecimals: 9,
          }
        : {}),
      connection: order.connection,
    });
    for (const field of [
      "expectedAmountOut",
      "minimumAmountOut",
      "amountIn",
      "feeAmount",
      "feeRatePpm",
      "slippageBps",
    ])
      assert.equal(preview[field], trader[field]);
    for (const field of [
      "inputMint",
      "outputMint",
      "pool",
      "ammConfig",
      "inputDecimals",
      "outputDecimals",
    ])
      assert.equal(preview[field], trader.policy[field]);
    assert.deepEqual(calls, [publicAccounts]);
    assert.deepEqual(order.calls, calls);
    assert.equal(
      "message" in preview || "swap" in preview || "policy" in preview,
      false,
    );
    await assert.rejects(
      assertFreshDevnetQuote(preview, connection),
      /Unknown/,
    );
  }
});

test("local MCP reads only the public pool, calculates integer quantities and labels test liquidity", async (t) => {
  const { accounts } = rpc();
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { method, params: args, id } = JSON.parse(options.body);
    assert.equal(url, "https://api.devnet.solana.com");
    assert.equal(options.redirect, "error");
    assert.equal(options.credentials, "omit");
    reads.push([method, args]);
    const result =
      method === "getGenesisHash"
        ? genesis
        : {
            context: { slot: 100 },
            value: args[0].map((key) => {
              const row = accounts.get(key);
              return { ...row, data: [row.data.toString("base64"), "base64"] };
            }),
          };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  const quote = await devnetSwapQuote({
    direction: "WSOL-USDC",
    amountIn: "100000",
    slippageBps: 50,
    allowPublicRpc: true,
  });
  assert.deepEqual(reads, [
    ["getGenesisHash", []],
    [
      "getMultipleAccounts",
      [publicAccounts, { commitment: "confirmed", encoding: "base64" }],
    ],
  ]);
  assert.equal(quote.testOnly, true);
  assert.equal(quote.network, "solana:devnet");
  assert.equal(quote.amountIn.display, "0.0001 WSOL");
  assert.equal(quote.expectedAmountOut.raw, "199480");
  assert.equal(quote.expectedAmountOut.display, "0.19948 USDC");
  assert.equal(quote.minimumAmountOut.display, "0.198483 USDC");
  assert.equal(quote.tradeFee.display, "0.00000025 WSOL");
  assert.equal(quote.effectivePrice.display, "1994.8 USDC per WSOL");
  assert.equal(quote.effectivePrice.truncated, false);
  assert.match(quote.limits.join(" "), /Network fees/);
  assert.match(quote.limits.join(" "), /settlement/);
  const reverse = await devnetSwapQuote({
    direction: "USDC-WSOL",
    amountIn: "100001",
    slippageBps: 50,
    allowPublicRpc: true,
  });
  assert.equal(reverse.amountIn.display, "0.100001 USDC");
  assert.deepEqual(reads.slice(2), reads.slice(0, 2));
  assert.equal(reverse.tradeFee.display, "0.000251 USDC");
  assert.equal(reverse.minimumAmountOut.raw, "49623");
  assert.equal(reverse.effectivePrice.truncated, true);
  assert.equal(reverse.effectivePrice.numerator, "49872000000");
  assert.equal(reverse.effectivePrice.denominator, "100001000000000");
});
