// Devnet only. No wallet access, signing callback, simulation or submission.
import { randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import dcap from "@phala/dcap-qvl";
import {
  inspectSolanaTransaction,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { capsuleHttpTransport } from "qavvi-agent-kit/solana/http";
import { createTdxVerifier } from "qavvi-agent-kit/solana/tdx";
import {
  getDevnetPoolQuote,
  quoteDevnetSwap,
} from "qavvi-agent-kit/solana/quote";
import { publicConnection } from "../../src/devnet-swap-quote.mjs";
import { devnetRpc, genesis } from "../../src/capsules/devnet-rpc.js";
import { amount } from "../../src/capsules/wire.js";

const workerPin =
  "eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3";
const sender = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2";
const usage =
  "node examples/solana/watch-swap.mjs WSOL-USDC|USDC-WSOL amountIn targetAmountOut [--seconds 60] [--proof capsule.json]";
const expired = new Error("Watch expired.");

export function parseWatch([direction, amountIn, targetAmountOut, ...flags]) {
  const cap = direction === "WSOL-USDC" ? 1_000_000_000n : 1_000_000n;
  if (!["WSOL-USDC", "USDC-WSOL"].includes(direction) || amount(amountIn) > cap)
    throw Error(usage);
  amount(targetAmountOut);
  const values = new Map();
  for (let i = 0; i < flags.length; i += 2) {
    const name = flags[i],
      value = flags[i + 1];
    if (
      !["--seconds", "--proof"].includes(name) ||
      values.has(name) ||
      !value ||
      value.startsWith("-")
    )
      throw Error(usage);
    values.set(name, value);
  }
  const seconds = values.get("--seconds") ?? "60";
  if (!/^[1-9][0-9]{0,3}$/.test(seconds) || Number(seconds) > 3600)
    throw Error(usage);
  return {
    direction,
    amountIn,
    targetAmountOut,
    seconds: Number(seconds),
    proof: values.get("--proof"),
  };
}

// The first quote is just a local trigger. Only a fresh second snapshot can
// produce an unsigned swap. A price drop resumes the watch. Other errors stop it.
export async function waitForQuote(
  { direction, amountIn, targetAmountOut },
  {
    connection,
    deadline,
    read = getDevnetPoolQuote,
    prepare = quoteDevnetSwap,
    wait = sleep,
    now = Date.now,
  },
) {
  const params = { direction, amountIn, slippageBps: 50, connection };
  while (now() < deadline) {
    const preview = await read(params);
    if (now() >= deadline) break;
    if (now() >= preview.expiresAt) throw Error("Stale pool snapshot.");
    if (BigInt(preview.expectedAmountOut) >= BigInt(targetAmountOut)) {
      try {
        const quote = await prepare({
          ...preview,
          ...params,
          targetAmountOut,
          sender,
        });
        if (now() >= deadline) break;
        if (
          now() >= quote.expiresAt ||
          quote.slot < preview.slot ||
          quote.swap.sender !== sender ||
          quote.swap.pool !== preview.pool ||
          quote.swap.inputMint !== preview.inputMint ||
          quote.swap.outputMint !== preview.outputMint ||
          quote.swap.amountIn !== amountIn ||
          quote.swap.minimumAmountOut !== quote.minimumAmountOut ||
          BigInt(quote.minimumAmountOut) < BigInt(targetAmountOut)
        )
          throw Error("Swap quote no longer matches.");
        return quote;
      } catch (error) {
        if (error.code !== "QAVVI_TARGET_NOT_MET") throw error;
      }
    }
    await wait(Math.min(10_000, Math.max(0, deadline - now())));
  }
  throw expired;
}

export async function verifyQuote(quote, trust, deadline) {
  if (Date.now() >= deadline) throw expired;
  if (Date.now() >= quote.expiresAt) throw Error("Stale swap quote.");
  const { message, policy, minimumAmountOut } = quote;
  const context = {
    ...trust,
    walletPolicy: true,
    challenge: randomBytes(32).toString("hex"),
    message,
    policy,
  };
  const proof = await reviewSolanaTransaction(context);
  const checked = await inspectSolanaTransaction({ ...context, ...proof });
  if (Date.now() >= deadline) throw expired;
  if (
    !checked.hardwareVerified ||
    Date.now() >= Math.min(quote.expiresAt, checked.expiresAt) ||
    checked.policy.genesisHash !== genesis ||
    checked.policy.maxAmountIn !== quote.amountIn ||
    checked.transfer.sender !== sender ||
    checked.transfer.amountIn !== quote.amountIn ||
    checked.transfer.minimumAmountOut !== minimumAmountOut ||
    checked.policy.minAmountOut !== minimumAmountOut
  )
    throw Error("Unverified swap review.");
  return { capsule: proof.capsule, reviewId: checked.reviewId };
}

async function main(options) {
  const deadline = Date.now() + options.seconds * 1000;
  const timeout = AbortSignal.timeout(options.seconds * 1000);
  let cutoff = deadline;
  const boundedFetch = (url, init) => {
    if (Date.now() >= cutoff) throw expired;
    return fetch(url, {
      ...init,
      signal: AbortSignal.any([timeout, init.signal]),
    });
  };
  const connection = {
    ...publicConnection(boundedFetch),
    getLatestBlockhashAndContext: (config) =>
      devnetRpc(boundedFetch, "getLatestBlockhash", [config]),
  };
  let step = "reading the Solana devnet pool";
  console.error(
    "Watching the public Raydium devnet pool locally. Press Ctrl+C to cancel.",
  );
  try {
    const quote = await waitForQuote(options, { connection, deadline });
    cutoff = Math.min(deadline, quote.expiresAt);
    step = "checking the pinned Intel TDX worker and signed review";
    const measurements = JSON.parse(
      await readFile(
        new URL(
          "../../docs/tdx/qavvi-tdx-measurements-" + workerPin + ".json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const { capsule, reviewId } = await verifyQuote(
      quote,
      {
        workerPin,
        verifyHardware: createTdxVerifier({
          measurements,
          loadCollateral: (bytes) =>
            dcap.getCollateralFromPcs(bytes, {
              signal: timeout,
              timeoutMs: 10_000,
            }),
        }),
        transport: capsuleHttpTransport({
          url: "https://qavvi.xyz/api/solana/v1/tdx",
          fetch: boundedFetch,
        }),
      },
      deadline,
    );
    // Never export the private message, policy, challenge or disclosure opening.
    step = "writing the proof file";
    if (options.proof)
      await writeFile(options.proof, JSON.stringify(capsule) + "\n", {
        flag: "wx",
        mode: 0o600,
      });
    console.log(
      JSON.stringify({
        network: "solana:devnet",
        slot: quote.slot,
        targetMet: true,
        hardwareVerified: true,
        reviewId,
        workerPin,
        authorizesSigning: false,
      }),
    );
  } catch (error) {
    if (error === expired || timeout.aborted || Date.now() >= deadline) {
      console.error("Watch expired without a verified review.");
      process.exitCode = 2;
      return;
    }
    console.error(
      error.code === "EEXIST"
        ? "Proof file already exists. Choose a new file."
        : "Watch failed while " + step + ".",
    );
    process.exitCode = 1;
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    await main(parseWatch(process.argv.slice(2)));
  } catch {
    console.error(usage);
    console.error(
      "Enter positive integer base units, at most one input token and 1 to 3600 seconds.",
    );
    process.exitCode = 1;
  }
}
