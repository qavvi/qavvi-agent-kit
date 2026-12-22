#!/usr/bin/env node
// No connected wallet or broadcast path. Rehearsal signs only a local
// LiteSVM transaction with a fresh throwaway key and synthetic blockhash.
import { randomBytes } from "node:crypto";
import {
  mainnetBlockhash,
  mainnetGenesis,
  mainnetSettlementRpc,
} from "../src/capsules/devnet-rpc.js";
import {
  createMainnetUsdcPayment,
  parseUsdcAmount,
  reviewMainnetUsdcPayment,
  usdcMint,
} from "../src/capsules/usdc.js";

async function review(options) {
  if (Object.hasOwn(process.env, "QAVVI_API_KEY")) {
    const { reviewProjectUsdcPayment } = await import(
      "../src/capsules/payment-server.js"
    );
    return reviewProjectUsdcPayment(options, process.env.QAVVI_API_KEY);
  }
  return reviewMainnetUsdcPayment(options);
}

const rehearsal = process.argv.length === 3 && process.argv[2] === "--rehearse";

async function check() {
  if (rehearsal) {
    const { rehearseUsdcPayment } = await import("./usdc-rehearsal.mjs");
    console.log(JSON.stringify(await rehearseUsdcPayment(review), null, 2));
    return;
  }
  if (process.argv.length !== 2) throw Error("Invalid arguments.");
  if ((await mainnetSettlementRpc("getGenesisHash", [])) !== mainnetGenesis)
    throw Error("Unexpected Solana network.");
  const block = await mainnetBlockhash();
  const slot = block?.context?.slot;
  if (!Number.isSafeInteger(slot) || slot <= 0)
    throw Error("Expected a mainnet blockhash.");
  const terms = {
    sender: "8VkYENhMpecLZhdqyz94rSraFByaLMKP1ojhnRmGKDo9",
    recipient: "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh",
    amount: parseUsdcAmount("1"),
  };
  const options = {
    ...terms,
    message: createMainnetUsdcPayment({
      ...terms,
      recentBlockhash: block.value.blockhash,
    }),
    challenge: randomBytes(32).toString("hex"),
  };
  const { workerPin, transfer } = await review(options);
  console.log(
    JSON.stringify(
      {
        network: "solana-mainnet",
        blockhashSlot: slot,
        review: "ML-DSA-65",
        workerPin,
        mint: usdcMint,
        amount: transfer.amount,
        decimals: transfer.decimals,
        unsigned: true,
        submitted: false,
        settlementChecked: false,
      },
      null,
      2,
    ),
  );
}
if (process.argv.length === 3 && process.argv[2] === "--help")
  console.log(
    "Usage: qavvi-check-usdc [--rehearse]\nVerifies a hardware review for an unsigned 1 USDC message with example accounts. Requires network access. Does not check balances, sign or send.\n--rehearse adds local signing and execution using a disposable LiteSVM account. No mainnet submission.",
  );
else
  check().catch(() => {
    console.error(
      rehearsal
        ? "USDC rehearsal failed. Check hardware availability, litesvm@1.6.4 and @solana/kit@8.7.0. No funds sent."
        : process.argv.length !== 2
          ? "Usage: qavvi-check-usdc [--rehearse]"
          : "USDC review failed. Check the SDK version, mainnet RPC and hardware service. No funds sent.",
    );
    process.exitCode = 1;
  });
