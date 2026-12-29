// Pay once with faucet SOL, discard the answer, then ask for its receipt again.
// No wallet, address, RPC or amount options. A payment is never sent twice.
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  ASSET_SOL, NETWORK_EDGENET_PQ, PQ402_API_BASE,
  preparePayment, recoverReceipt, sendPayment, verifyReceipt,
} from "@pq402xyz/sdk";
import { edgenetReadRpc } from "../../src/capsules/devnet-rpc.js";
import { verifyReadinessExecution } from "../../src/capsules/readiness.js";
import { genesis, publicPayment, txOptions } from "./proof.mjs";

const { amountLamports: amount, payTo, resource } = publicPayment;
const network = NETWORK_EDGENET_PQ;
function check(ok) {
  if (!ok) throw Error();
}

// Read-only. The prepared payment names the transaction, so neither the
// recovered receipt nor the RPC can substitute another one.
export async function recoverPayment(payment, reads = 60) {
  const { receipt, reissued } = await recoverReceipt(payment, { api: PQ402_API_BASE });
  check(verifyReceipt(receipt, { network, asset: ASSET_SOL, amount, payTo, resource }).valid);
  check(receipt.fields.transaction === payment.transaction && receipt.fields.payer === payment.payer);

  const read = (method, params = []) => edgenetReadRpc(globalThis.fetch, method, params);
  check(await read("getGenesisHash") === genesis);
  let tx = null;
  for (let i = 0; i < reads && tx === null; i++) {
    if (i > 0) await sleep(1000);
    tx = await read("getTransaction", [payment.transaction, txOptions]);
  }
  check(tx !== null);
  check(await read("getGenesisHash") === genesis);
  const report = verifyReadinessExecution(new Uint8Array(Buffer.from(tx.transaction[0], "base64")), tx);
  check(report.transactionId === payment.transaction && report.execution === "success");
  check(report.balanceReplayVerified && report.transfers.length === 1);
  const [transfer] = report.transfers;
  check(transfer.sender === payment.payer && transfer.recipient === payTo && transfer.lamports === amount);
  return {
    network, transactionId: report.transactionId, slot: report.slot,
    amountLamports: amount, feeLamports: report.feeLamports,
    receiptRecovered: true, receiptReissued: reissued, receiptVerified: true,
    balanceReplayVerified: true, finalityVerified: false, authorizesCredit: false,
  };
}

export async function payAndRecover(args) {
  if (!isDeepStrictEqual(args, ["--live"])) throw Error("Usage: node recover.mjs --live");
  // Without a signer, the SDK funds a temporary wallet from PQ402's faucet.
  const terms = await fetch(resource, {
    redirect: "error", credentials: "omit", signal: AbortSignal.timeout(10000),
  });
  const payment = await preparePayment(resource, terms, {
    maxLamports: BigInt(amount),
    beforeEdgenetSign: (request) => check(request.payTo === payTo && request.amount === amount &&
      request.splits === undefined),
  });
  // Treat every outcome as unknown, as if the connection had dropped.
  await sendPayment(payment).then(({ response }) => {
    response.body?.cancel().catch(() => {});
  }, () => {});
  return recoverPayment(payment);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await payAndRecover(process.argv.slice(2)), null, 2));
  } catch {
    console.error(process.argv.length === 3 && process.argv[2] === "--live"
      ? "Could not recover and match the receipt. The test payment may have settled."
      : "Usage: node recover.mjs --live");
    process.exitCode = 1;
  }
}
