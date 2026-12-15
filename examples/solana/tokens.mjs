// Synthetic messages. No RPC, wallet, market quote, signing operation or funds.
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import {
  createSolanaWorker,
  createTokenTransferMessage,
  createSwapMessage,
  reviewSolanaTransaction,
  inspectSolanaTransaction,
} from "qavvi-agent-kit/solana";

const sender = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2";
const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const recentBlockhash = "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4";

const payment = {
  kind: "spl-transfer",
  genesisHash,
  sender,
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  mint: usdc,
  decimals: 6,
  maxAmount: "2000000",
};
const transfer = (amount) =>
  createTokenTransferMessage({ ...payment, amount, recentBlockhash });
const swap = {
  kind: "raydium-swap",
  genesisHash,
  sender,
  pool: "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4",
  ammConfig: "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: usdc,
  inputDecimals: 9,
  outputDecimals: 6,
  maxAmountIn: "10000000",
  minAmountOut: "100000",
};
const exchange = (minimumAmountOut) =>
  createSwapMessage({
    ...swap,
    amountIn: "1000000",
    minimumAmountOut,
    recentBlockhash,
    format: "v0",
  });

async function compare(policy, message, modified) {
  const seed = randomBytes(32);
  const worker = await createSolanaWorker({ seed, policy });
  seed.fill(0);
  try {
    // Local example only. Pin the worker independently in a real integration.
    const context = {
      policy,
      workerPin: worker.fingerprint,
      challenge: randomBytes(32).toString("hex"),
    };
    const disclosure = await reviewSolanaTransaction({
      ...context,
      message,
      transport: worker,
    });
    const inspect = (bytes) =>
      inspectSolanaTransaction({ ...context, ...disclosure, message: bytes });
    const result = await inspect(message);
    assert.equal(result.transfer.kind, policy.kind);
    // Both messages fit within policy. The worker approved only the first.
    await assert.rejects(inspect(modified), /differs/);
    console.log(
      policy.kind,
      "matched the original bytes and blocked a one-unit change.",
    );
  } finally {
    worker.close();
  }
}
await compare(payment, transfer("1000000"), transfer("1000001"));
await compare(swap, exchange("120000"), exchange("119999"));
console.log(
  "Local review only. No account state checked and no transaction signed or sent.",
);
