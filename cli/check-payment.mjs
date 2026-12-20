#!/usr/bin/env node
// No connected wallet, arbitrary transaction input or broadcast in this command.
// --rehearse uses a disposable in-memory signer and a synthetic blockhash.
import { randomBytes } from "node:crypto";
import { createTransferMessage } from "../src/capsules/solana.js";
import {
  mainnetBlockhash,
  mainnetGenesis,
  mainnetSettlementRpc,
} from "../src/capsules/devnet-rpc.js";
import { reviewMainnetPayment } from "../src/capsules/payment-guard.js";

async function review(options) {
  if (Object.hasOwn(process.env, "QAVVI_API_KEY")) {
    const { reviewProjectPayment } =
      await import("../src/capsules/payment-server.js");
    return reviewProjectPayment(options, process.env.QAVVI_API_KEY);
  }
  return reviewMainnetPayment(options);
}

const rehearsal = process.argv.length === 3 && process.argv[2] === "--rehearse";

async function check() {
  if (rehearsal) {
    const { rehearsePayment } = await import("./payment-rehearsal.mjs");
    console.log(JSON.stringify(await rehearsePayment(review), null, 2));
    return;
  }
  if (process.argv.length !== 2)
    throw Error("Run qavvi-check-payment without arguments.");
  if ((await mainnetSettlementRpc("getGenesisHash", [])) !== mainnetGenesis)
    throw Error("Unexpected Solana network.");
  const block = await mainnetBlockhash();
  const slot = block?.context?.slot;
  if (!Number.isSafeInteger(slot) || slot <= 0)
    throw Error("Could not obtain a mainnet blockhash.");
  const terms = {
    sender: "8VkYENhMpecLZhdqyz94rSraFByaLMKP1ojhnRmGKDo9",
    recipient: "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh",
    lamports: "1000000",
  };
  const message = createTransferMessage({
    ...terms,
    format: "v0",
    recentBlockhash: block.value.blockhash,
  });
  const guard = await review({
    ...terms,
    message,
    challenge: randomBytes(32).toString("hex"),
  });
  console.log("Solana mainnet blockhash read at slot", slot);
  console.log("Verified Intel TDX worker", guard.workerPin);
  console.log(
    "ML-DSA-65 review matched the exact unsigned payment for",
    guard.transfer.lamports,
    "lamports.",
  );
  console.log(
    "Example accounts only. No wallet connected, transaction signed or funds sent.",
  );
}
check().catch((error) => {
  console.error(
    rehearsal
      ? "Payment rehearsal failed. Check the hardware service, SDK and optional litesvm@1.6.4 and @solana/kit@8.7.0 packages. No funds were sent."
      : process.argv.length !== 2
        ? "Usage: qavvi-check-payment [--rehearse]"
        : "Payment check failed. Check Solana RPC access, hardware availability and the SDK release. No funds were sent.",
  );
  process.exitCode = 1;
});
