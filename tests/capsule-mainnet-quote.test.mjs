import assert from "node:assert/strict";
import { test } from "node:test";
import bs58 from "bs58";
import {
  mainnetPool,
  quoteMainnetSwap,
} from "../src/capsules/mainnet-quote.js";
import { TOKEN_PROGRAM_ID } from "../src/capsules/token.js";
import { normalizeSwapPolicy } from "../src/capsules/swap.js";
import { mainnetQuoteFixture } from "./fixtures/mainnet-quote.mjs";

const params = { amountIn: "500000", slippageBps: 50 };

test("mainnet quote reads only the public pool and computes the USDC floor locally", async () => {
  const { fetch, calls } = mainnetQuoteFixture();
  const q = await quoteMainnetSwap({ ...params, fetch });
  assert.deepEqual(calls, ["getGenesisHash", "getMultipleAccounts"]);
  assert.equal(q.network, "mainnet-beta");
  assert.equal(q.genesisHash, "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d");
  assert.equal(q.program, "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C");
  assert.equal(q.slot, 100);
  assert.equal(q.amountIn, "500000");
  assert.equal(q.feeRatePpm, 3000);
  assert.equal(q.feeAmount, "1500");
  assert.equal(q.expectedAmountOut, "29902");
  assert.equal(q.minimumAmountOut, "29753");
  assert.equal(q.priceImpactBps, 3);
  assert.ok(q.expiresAt > Date.now());
  assert.ok(Object.isFrozen(q));
  assert.deepEqual(JSON.parse(JSON.stringify(q)), q);
  // Independent validation by the same canonical route checker as Capsules.
  normalizeSwapPolicy({
    kind: "raydium-swap",
    sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
    genesisHash: q.genesisHash,
    pool: q.pool,
    ammConfig: q.ammConfig,
    inputMint: q.inputMint,
    outputMint: q.outputMint,
    inputDecimals: q.inputDecimals,
    outputDecimals: q.outputDecimals,
    maxAmountIn: q.amountIn,
    minAmountOut: q.minimumAmountOut,
  });
});

test("fee rounds up and zero slippage preserves the entire output", async () => {
  const { fetch } = mainnetQuoteFixture();
  const quote = await quoteMainnetSwap({
    amountIn: "500001",
    slippageBps: 0,
    fetch,
  });
  assert.equal(quote.feeAmount, "1501");
  assert.equal(quote.expectedAmountOut, "29902");
  assert.equal(quote.minimumAmountOut, quote.expectedAmountOut);
  const large = await quoteMainnetSwap({
    ...params,
    amountIn: "1000000000",
    fetch,
  });
  assert.equal(large.priceImpactBps, 3327);
});

test("invalid inputs and arbitrary routes cannot reach the RPC", async () => {
  const { calls, fetch } = mainnetQuoteFixture();
  for (const change of [
    { amountIn: "0" },
    { amountIn: 1 },
    { amountIn: "01" },
    { amountIn: "18446744073709551616" },
    { slippageBps: -1 },
    { slippageBps: 501 },
    { slippageBps: 1.5 },
    { pool: mainnetPool },
    { wallet: null },
    { rpc: "https://example.invalid" },
  ])
    await assert.rejects(quoteMainnetSwap({ ...params, fetch, ...change }));
  assert.deepEqual(calls, []);
});

test("wrong genesis stops before reading accounts", async () => {
  let calls = 0;
  const fetch = async (_, { body }) => {
    calls++;
    const { id, method } = JSON.parse(body);
    assert.equal(method, "getGenesisHash");
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    });
  };
  await assert.rejects(
    quoteMainnetSwap({ ...params, fetch }),
    /mainnet connection/,
  );
  assert.equal(calls, 1);
});

test("mainnet quote rejects altered ownership, fees, routes, vaults and balances", async () => {
  for (const mutate of [
    ({ rows }) => {
      rows.get(mainnetPool).owner = TOKEN_PROGRAM_ID;
    },
    ({ rows }) => {
      rows.get(mainnetPool).space = 1;
    },
    ({ config }) => config.writeBigUInt64LE(2500n, 12),
    ({ pool }) => {
      pool[390] = 1;
    },
    ({ pool }) => {
      pool[329] = 4;
    },
    ({ pool, vault0 }) => pool.set(bs58.decode(vault0), 104),
    ({ rows, vault1 }) => {
      rows.get(vault1).data[72] = 1;
    },
    ({ rows, vault0 }) => {
      rows.get(vault0).data[32] ^= 1;
    },
    ({ rows, vault0 }) => rows.get(vault0).data.writeBigUInt64LE(1n, 64),
    ({ rows, usdc }) => {
      rows.get(usdc).data[44] = 9;
    },
  ]) {
    const state = mainnetQuoteFixture();
    mutate(state);
    await assert.rejects(quoteMainnetSwap({ ...params, fetch: state.fetch }));
  }
});

test("the mainnet price fails closed on missing or noncanonical account data", async () => {
  for (const change of [
    (result) => result.value.pop(),
    (result) => {
      result.value[0] = null;
    },
    (result) => {
      result.value[0].data[0] += " ";
    },
    (result) => {
      result.context.slot = 0;
    },
  ]) {
    const fixture = mainnetQuoteFixture();
    const fetch = async (url, init) => {
      const body = await (await fixture.fetch(url, init)).json();
      if (body.result?.value) change(body.result);
      return Response.json(body);
    };
    await assert.rejects(
      quoteMainnetSwap({ ...params, fetch }),
      /Incomplete mainnet|malformed mainnet|account encoding|snapshot slot/,
    );
  }
});

test("a stale mainnet estimate cannot be returned after slow RPC reads", async (t) => {
  const { fetch } = mainnetQuoteFixture();
  const now = Date.now();
  let elapsed = 0;
  t.mock.method(Date, "now", () => now + elapsed);
  await assert.rejects(
    quoteMainnetSwap({
      ...params,
      async fetch(url, init) {
        const result = await fetch(url, init);
        elapsed += 30000;
        return result;
      },
    }),
    /Pool quote expired/,
  );
});
