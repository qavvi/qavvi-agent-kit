import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import * as usdc from "qavvi-agent-kit/solana/usdc";
import { reviewProjectUsdcPayment } from "qavvi-agent-kit/solana/payment/server";
import { reviewTokenTransfer } from "../src/capsules/token.js";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
const {
  createMainnetUsdcPayment,
  parseUsdcAmount,
  formatUsdcAmount,
  usdcMint,
} = usdc;

const sender = "8VkYENhMpecLZhdqyz94rSraFByaLMKP1ojhnRmGKDo9";
const recipient = "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh";
const fields = {
  sender,
  recipient,
  amount: "1000001",
  recentBlockhash: mainnetGenesis,
};
const message = createMainnetUsdcPayment(fields);
const options = {
  sender,
  recipient,
  amount: fields.amount,
  message,
  challenge: "0".repeat(64),
};

test("USDC conversion stays exact up to the inclusive u64 limit", () => {
  for (const [display, raw] of [
    ["0.000001", "1"],
    ["0.1", "100000"],
    ["1", "1000000"],
    ["1.000001", "1000001"],
    ["9007199254.740993", "9007199254740993"],
    ["18446744073709.551615", "18446744073709551615"],
  ]) {
    assert.equal(parseUsdcAmount(display), raw);
    assert.equal(formatUsdcAmount(raw), display);
  }
  assert.equal(parseUsdcAmount("1.000000"), "1000000");
  assert.equal(parseUsdcAmount("0.010000"), "10000");
  for (let i = 1n; i <= 64n; i++) {
    const raw = ((1n << i) - 1n).toString();
    assert.equal(parseUsdcAmount(formatUsdcAmount(raw)), raw);
  }
});

test("ambiguous amounts, rounding and overflows are rejected", () => {
  for (const invalid of [
    "",
    "0",
    "0.000000",
    "-1",
    "001",
    "+1",
    "0.0000009",
    "1e6",
    " 1",
    "1\n",
    "1.",
    ".2",
    "1,50",
    "1_000",
    1,
    1n,
    null,
    ["1"],
    "18446744073709.551616",
  ])
    assert.throws(() => parseUsdcAmount(invalid));
  for (const invalid of [
    "0",
    "00",
    "-1",
    ".5",
    10,
    "1.1",
    "18446744073709551616",
  ])
    assert.throws(() => formatUsdcAmount(invalid));
});

test("builder has no mint, precision, token program or instruction overrides", () => {
  const result = reviewTokenTransfer(message, {
    kind: "spl-transfer",
    genesisHash: mainnetGenesis,
    sender,
    recipient,
    maxAmount: fields.amount,
    mint: usdcMint,
    decimals: 6,
  });
  assert.equal(result.amount, fields.amount);
  assert.equal(result.format, "v0");
  assert.equal(result.decimals, 6);
  assert.equal(result.mint, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.equal("reviewUsdcPayment" in usdc, false);
  for (const bad of [
    { amount: "0" },
    { decimals: 6 },
    { format: "legacy" },
    { recipient: sender },
    { mint: usdcMint },
    { sender: mainnetGenesis },
    { recentBlockhash: "" },
    { [Symbol()]: true },
  ])
    assert.throws(() => createMainnetUsdcPayment({ ...fields, ...bad }));
  assert.throws(
    () =>
      createMainnetUsdcPayment({
        ...fields,
        get amount() {
          throw Error("getter executed");
        },
      }),
    /policy fields/,
  );
});

test("project review never retries anonymously or sends a key on invalid inputs", async (t) => {
  const key = "qv_project_" + "d".repeat(64);
  const send = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: key }, { status: 401 }),
  );
  await assert.rejects(reviewProjectUsdcPayment(options, "bad"), /project key/);
  await assert.rejects(
    reviewProjectUsdcPayment({ ...options, amount: "1000000" }, key),
  );
  assert.equal(send.mock.callCount(), 0);
  await assert.rejects(reviewProjectUsdcPayment(options, key), {
    message: "Capsule worker request failed.",
  });
  assert.equal(send.mock.callCount(), 1);
  const [url, init] = send.mock.calls[0].arguments;
  assert.equal(url, "https://qavvi.xyz/api/solana/v1/tdx/attest");
  assert.equal(init.headers["X-Qavvi-Key"], key);
  assert.equal(init.redirect, "error");
  assert.equal(init.credentials, "omit");
  assert.deepEqual(Object.keys(JSON.parse(init.body)), ["nonce"]);
  await assert.rejects(
    usdc.reviewMainnetUsdcPayment(options),
    /request failed/,
  );
  assert.equal(
    send.mock.calls[1].arguments[1].headers["X-Qavvi-Key"],
    undefined,
  );
});

test("USDC check CLI has no wallet, RPC or broadcast parameters", () => {
  const run = (...args) =>
    execFileSync(process.execPath, ["cli/check-usdc.mjs", ...args], {
      encoding: "utf8",
      stdio: "pipe",
    });
  assert.match(run("--help"), /Does not check balances/);
  for (const arg of ["--send", "--wallet", "--rpc", "--api-key"])
    assert.throws(
      () => run(arg, "private-value"),
      (error) =>
        error.status === 1 &&
        error.stdout === "" &&
        /^Usage: qavvi-check-usdc[^\n]*\n$/.test(error.stderr) &&
        !error.stderr.includes("private-value"),
    );
});
