#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, normalize } from "node:path";
import {
  createSolanaWorker,
  createSwapMessage,
  reviewSolanaTransaction,
} from "../src/capsules/solana.js";
import {
  createSolanaReview,
  verifySolanaReview,
} from "../src/capsules/review.js";

const usage = `Usage: qavvi-capsule-example <new-folder>
Run a synthetic Solana swap review offline. No wallet, keys or funds needed.`;

// Same synthetic Raydium swap as Capsule Check. Both candidates fit the
// policy. Only the original minimum output was part of the signed review.
const policy = {
  kind: "raydium-swap",
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  pool: "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4",
  ammConfig: "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  inputDecimals: 9,
  outputDecimals: 6,
  maxAmountIn: "500000000",
  minAmountOut: "15000000",
};

function swap(minimumAmountOut) {
  return createSwapMessage({
    ...policy,
    amountIn: "250000000",
    minimumAmountOut,
    recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4",
    format: "v0",
  });
}

async function sample() {
  const original = swap("25000000");
  const changed = swap("20000000");
  const seed = randomBytes(32);
  const worker = await createSolanaWorker({ seed, policy }).finally(() =>
    seed.fill(0),
  );
  try {
    const workerPin = worker.fingerprint;
    const context = {
      message: original,
      policy,
      workerPin,
      challenge: randomBytes(32).toString("hex"),
    };
    const disclosure = await reviewSolanaTransaction({
      ...context,
      transport: worker,
    });
    const review = await createSolanaReview({ ...context, ...disclosure });
    const check = (candidate) =>
      verifySolanaReview({ review, workerPin, candidate });
    const before = await check(original);
    const after = await check(changed);
    if (
      !before.matches ||
      after.matches ||
      after.changes.length !== 1 ||
      after.changes[0].field !== "Minimum output (base units)" ||
      after.changes[0].before !== "25000000" ||
      after.changes[0].after !== "20000000"
    )
      throw Error("Unexpected swap comparison.");
    return { review, workerPin, original, changed };
  } finally {
    worker.close();
  }
}

async function main(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  const dir = normalize(args[0] ?? "");
  if (
    args.length !== 1 ||
    !args[0]?.trim() ||
    dir.startsWith("-") ||
    /[\x00-\x1f\x7f-\x9f\u2028\u2029]/u.test(dir)
  ) {
    console.error(usage);
    process.exitCode = 1;
    return;
  }
  const { review, workerPin, original, changed } = await sample();
  await mkdir(dir, { mode: 0o700 });
  const save = (name, bytes) =>
    writeFile(join(dir, name), bytes, { flag: "wx", mode: 0o600 });
  await save("review.json", JSON.stringify(review) + "\n");
  await save("original.bin", original);
  await save("changed.bin", changed);

  // Quote the supplied path before presenting copyable POSIX shell commands.
  const path = (file) => "'" + join(dir, file).replaceAll("'", "'\\''") + "'";
  const command = (file) =>
    "npx --no-install qavvi-verify-capsule " +
    path("review.json") +
    " --pin " +
    workerPin +
    " --message " +
    path(file);
  console.log(
    [
      "Local swap example. No wallet, keys or funds needed.",
      "A temporary software worker signed the review. No hardware attestation or RPC calls.",
      "No transaction was signed or sent.",
      "",
      "Worker pin: " + workerPin,
      "For real reviews, obtain this fingerprint independently from your worker operator.",
      "",
      "original.bin matches the review for 0.25 wrapped SOL with a minimum of 25 USDC.",
      "changed.bin fails the comparison because the minimum fell to 20 USDC.",
      "Both fit the policy. The worker reviewed only the original.",
      "",
      "Repeat the comparisons locally. The second command exits with code 1 as expected.",
      command("original.bin"),
      command("changed.bin"),
    ].join("\n"),
  );
}

main(process.argv.slice(2)).catch((error) => {
  console.error(
    error?.code === "EEXIST"
      ? "Choose a new folder. Existing files are never overwritten."
      : "Could not complete the example. Use a new folder in a writable directory.",
  );
  process.exitCode = 1;
});
