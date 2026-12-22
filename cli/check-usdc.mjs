#!/usr/bin/env node
// Review only. There is no wallet, transaction signature or broadcast path.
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

async function check() {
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
  const { workerPin, transfer } = Object.hasOwn(process.env, "QAVVI_API_KEY")
    ? await (
        await import("../src/capsules/payment-server.js")
      ).reviewProjectUsdcPayment(options, process.env.QAVVI_API_KEY)
    : await reviewMainnetUsdcPayment(options);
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
    "Usage: qavvi-check-usdc\nVerifies a hardware review for an unsigned 1 USDC message with example accounts. Requires network access. Does not check balances, sign or send.",
  );
else
  check().catch(() => {
    console.error(
      process.argv.length !== 2
        ? "Usage: qavvi-check-usdc"
        : "USDC review failed. Check the SDK version, mainnet RPC and hardware service. No funds sent.",
    );
    process.exitCode = 1;
  });
