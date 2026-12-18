#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  inspectMainnetProgram,
  inspectVaultApproval,
  rehearseMainnetSwap,
} from "../src/capsules/mainnet.js";
import { getMainnetPoolQuote } from "../src/capsules/quote.js";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";

const read = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const usdc = (raw) => {
  const digits = raw.padStart(7, "0");
  return digits.slice(0, -6) + "." + digits.slice(-6);
};

// Reuse the signed instruction and exact reserves exercised by the Rust VM.
// This checks the approval and math only. It does not execute the program.
async function offlineCheck() {
  const fixture = read("../tests/fixtures/vault-swap.json");
  const pool = read("../programs/vault-tests/tests/pool.json");
  const publicKey = Buffer.from(fixture.publicKey, "base64");
  if (
    hash(publicKey) !==
      "ed9344712c66df7b5754333785c9a845abc5affdbfbdc8f3402fb2c02b03d798" ||
    hash(JSON.stringify(pool)) !==
      "df18724aa6af5eab72f7643bd021debbdb3a72b2f2c33cfd6833fddf9877887c"
  )
    throw Error("Incorrect reference data.");
  const amountIn = "500000";
  const minimumAmountOut = "27500";
  const { digest } = inspectVaultApproval(
    {
      programId: fixture.programId,
      accounts: fixture.accounts,
      data: Buffer.from(fixture.data, "base64"),
    },
    {
      publicKey,
      nonce: "0",
      slot: 1000,
      validUntilSlot: 1090,
      amountIn,
      minimumAmountOut,
    },
  );
  const connection = {
    getGenesisHash: () => mainnetGenesis,
    getMultipleAccountsInfoAndContext: (keys) => ({
      context: { slot: pool.slot },
      value: keys.map((key) => {
        const row = pool.accounts[key.toBase58()];
        return {
          owner: row.owner,
          executable: false,
          data: Buffer.from(row.data, "base64"),
        };
      }),
    }),
  };
  const quote = await getMainnetPoolQuote({
    connection,
    amountIn,
    slippageBps: 0,
  });
  if (
    digest !== fixture.digest ||
    quote.expectedAmountOut !== "28142" ||
    BigInt(quote.expectedAmountOut) < BigInt(minimumAmountOut)
  )
    throw Error("Inconsistent swap fixture.");
  return {
    mode: "offline-fixture",
    poolSlot: pool.slot,
    digest,
    authorization: "ML-DSA-44",
    amountIn,
    minimumAmountOut,
    expectedAmountOut: quote.expectedAmountOut,
    broadcast: false,
    settled: false,
  };
}

const args = process.argv.slice(2);
if (
  new Set(args).size !== args.length ||
  args.some((arg) => !["--offline", "--json"].includes(arg))
) {
  console.error("Usage: qavvi-vault-preview [--offline] [--json]");
  process.exitCode = 2;
} else if (args.includes("--offline")) {
  try {
    const result = await offlineCheck();
    console.log(
      args.includes("--json")
        ? JSON.stringify(result, null, 2)
        : [
            "Qavvi vault fixture verified offline",
            "ML-DSA-44 approved 0.0005 WSOL for at least " +
              usdc(result.minimumAmountOut) +
              " USDC.",
            "The frozen pool at slot " +
              result.poolSlot +
              " quotes " +
              usdc(result.expectedAmountOut) +
              " USDC.",
            "Approval digest " + result.digest,
            "Signature and pool math only. No network request or transaction.",
          ].join("\n"),
    );
  } catch {
    console.error("The offline vault fixture could not be verified.");
    process.exitCode = 1;
  }
} else {
  try {
    const programs = await inspectMainnetProgram();
    const result = await rehearseMainnetSwap({
      amountIn: "500000",
      slippageBps: 50,
    });
    const { quote } = result;
    if (args[0] === "--json") {
      console.log(JSON.stringify({ ...result, programs }, null, 2));
    } else {
      console.log(
        [
          "Qavvi vault rehearsal",
          "Read-only mainnet data. Local test keys. No funds sent.",
          "",
          "Raydium WSOL/USDC at slot " + quote.slot,
          "Reference pool  " + quote.pool,
          "Input           0.000500000 WSOL",
          "Estimated       " + usdc(quote.expectedAmountOut) + " USDC",
          "Minimum         " +
            usdc(quote.minimumAmountOut) +
            " USDC at 0.5% slippage",
          "Pool fee        " + quote.feeAmount + " WSOL lamports",
          "Curve impact    " + quote.priceImpactBps + " bps, rounded up",
          "This small pool is a reference only.",
          "",
          "Verified locally with " +
            result.authorization +
            " and " +
            result.feeSignature,
          "Solana v1 size  " + result.transactionBytes + " of 4096 bytes",
          "Approval digest " + result.digest,
          "",
          "Program checks at finalized slot " + programs.slot,
          programs.transactionV1.active
            ? "Transaction v1 active since slot " +
              programs.transactionV1.activationSlot
            : "Transaction v1 activation not confirmed",
          ...programs.programs.map((p) => p.role + "  " + p.status),
          "Mainnet execution disabled. The experimental vault runs in tests only.",
        ].join("\n"),
      );
    }
  } catch {
    console.error(
      "Could not complete the mainnet checks and local rehearsal. No transaction was submitted.",
    );
    process.exitCode = 1;
  }
}
