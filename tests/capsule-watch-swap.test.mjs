import assert from "node:assert/strict";
import { test } from "node:test";
import { createSwapMessage } from "qavvi-agent-kit/solana";
import {
  parseWatch,
  waitForQuote,
  verifyQuote,
} from "../examples/solana/watch-swap.mjs";

const args = ["WSOL-USDC", "500000", "1900"];
const options = parseWatch(args);
const preview = {
  slot: 10,
  expiresAt: 30_000,
  expectedAmountOut: "1900",
  pool: "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
};
const sender = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2";
const swap = {
  ...preview,
  sender,
  amountIn: "500000",
  minimumAmountOut: "1900",
};
const quote = { slot: 11, expiresAt: 35_000, swap, minimumAmountOut: "1900" };

test("accepts explicit devnet directions, bounded durations and positive atomic amounts only", () => {
  assert.equal(options.seconds, 60);
  assert.equal(
    parseWatch([
      "USDC-WSOL",
      "1000000",
      "1",
      "--proof",
      "example.json",
      "--seconds",
      "3600",
    ]).proof,
    "example.json",
  );
  for (const invalid of [
    [],
    ["SOL-USDC", "100", "2"],
    ["USDC-WSOL", "1000001", "1"],
    ["WSOL-USDC", "1000000001", "1"],
    ["WSOL-USDC", "1.3", "5"],
    ["WSOL-USDC", "20", "0"],
    ["USDC-WSOL", "1", "18446744073709551616"],
    [...args, "--wallet", "test"],
    [...args, "--seconds", "3601"],
    [...args, "--seconds", "0"],
    [...args, "--proof"],
    [...args, "--seconds", "3", "--seconds", "5"],
  ])
    assert.throws(() => parseWatch(invalid));
});

test("waits below target, handles a moving quote and passes the exact floor to the fresh quote", async () => {
  let clock = 0,
    reads = 0,
    prepares = 0;
  const result = await waitForQuote(options, {
    deadline: 30_000,
    now: () => clock,
    wait: (ms) => (clock += ms),
    read(params) {
      assert.equal(params.direction, options.direction);
      assert.equal(params.amountIn, options.amountIn);
      assert.equal(params.targetAmountOut, undefined);
      return ++reads === 1
        ? { ...preview, expectedAmountOut: "1899" }
        : preview;
    },
    prepare(params) {
      assert.equal(params.sender, sender);
      assert.equal(params.targetAmountOut, options.targetAmountOut);
      if (++prepares === 1)
        throw Object.assign(Error("price changed"), {
          code: "QAVVI_TARGET_NOT_MET",
        });
      return quote;
    },
  });
  assert.equal(result, quote);
  assert.deepEqual([reads, prepares, clock], [3, 2, 20_000]);
});

test("stops after the deadline, including an in-flight price read", async () => {
  for (const duration of [0, 20_000]) {
    let clock = 0,
      reads = 0;
    await assert.rejects(
      waitForQuote(options, {
        deadline: 13_000,
        now: () => clock,
        wait: (ms) => (clock += ms),
        read() {
          reads++;
          clock += duration;
          return duration ? preview : { ...preview, expectedAmountOut: "10" };
        },
        prepare: () => assert.fail("deadline passed"),
      }),
      /expired/,
    );
    assert.equal(reads, duration ? 1 : 2);
    assert.equal(clock, duration || 13_000);
  }
});

test("rejects stale or weakened quotes and stops on network errors without a retry", async () => {
  const request = {
    deadline: 9000,
    now: () => 0,
    read: () => preview,
    wait: () => assert.fail("unexpected retry"),
  };
  for (const patch of [
    { slot: 9 },
    { expiresAt: 0 },
    { minimumAmountOut: "1899", swap: { ...swap, minimumAmountOut: "1899" } },
    { swap: { ...swap, inputMint: preview.outputMint } },
    { swap: { ...swap, amountIn: "500001" } },
  ]) {
    await assert.rejects(
      waitForQuote(options, {
        ...request,
        prepare: () => ({ ...quote, ...patch }),
      }),
      /no longer matches/,
    );
  }
  await assert.rejects(
    waitForQuote(options, {
      ...request,
      prepare: () => {
        throw Error("network unavailable");
      },
    }),
    /network unavailable/,
  );
});

test("no software fallback when hardware evidence is unavailable", async () => {
  const policy = {
    sender,
    kind: "raydium-swap",
    genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    pool: preview.pool,
    ammConfig: "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy",
    inputMint: preview.inputMint,
    inputDecimals: 9,
    outputMint: preview.outputMint,
    outputDecimals: 6,
    maxAmountIn: options.amountIn,
    minAmountOut: options.targetAmountOut,
  };
  const message = createSwapMessage({
    ...policy,
    ...swap,
    recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4",
  });
  const trust = {
    verifyHardware: () => false,
    workerPin: "a".repeat(64),
    transport: {
      attestedManifest() {
        throw Error("attestation failed");
      },
      review() {
        assert.fail("no dispatch without hardware");
      },
      manifest() {
        assert.fail("no software fallback");
      },
    },
  };
  const future = Date.now() + 10000;
  const ready = {
    ...quote,
    amountIn: options.amountIn,
    policy,
    message,
    expiresAt: future,
  };
  await assert.rejects(verifyQuote(ready, trust, 0), /expired/);
  await assert.rejects(verifyQuote(ready, trust, future), /attestation failed/);
});
