// Adapted from PQ402 Core's receipt recovery in qavvi/qavvi-agent-kit#6.
// Only the mock transports in mock-pqpay.mjs are used by the demo.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ASSET_SOL, NETWORK_EDGENET_PQ, PQ402_API_BASE, base64ToBytes, recoverReceipt, verifyReceipt,
} from "@pq402xyz/sdk";
import { edgenetReadRpc } from "../../src/capsules/devnet-rpc.js";
import { verifyReadinessExecution } from "../../src/capsules/readiness.js";
import { fields } from "../../src/capsules/wire.js";
import { parseProjectJson } from "../../src/project-json.mjs";
import { dropReceipt, openRecovery } from "./mock-pqpay.mjs";
import { genesis, publicPayment, txOptions } from "./proof.mjs";

const { amountLamports: amount, payTo, resource, payer, transactionId } = publicPayment;
const network = NETWORK_EDGENET_PQ;
const entry = fileURLToPath(import.meta.url);
function check(ok) {
  if (!ok) throw Error("PQPay recovery failed.");
}

// The SDK returns the checked receipt but drops the HTTP status and outer
// payment identifiers. Validate the recovery envelope and pass the same bytes on.
async function checkedRecovery(response) {
  check(response.status === 200 && !response.redirected);
  check(/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type")));
  const buffer = Buffer.alloc(65536);
  let size = 0;
  for await (const chunk of response.body) {
    check(chunk.length <= buffer.length - size);
    buffer.set(chunk, size);
    size += chunk.length;
  }
  const bytes = buffer.subarray(0, size);
  const answer = fields(parseProjectJson(bytes, buffer.length), [
    "recovered", "reissued", "transaction", "network", "receipt",
  ]);
  check(answer.recovered === true && typeof answer.reissued === "boolean");
  check(answer.transaction === transactionId && answer.network === network);
  return new Response(bytes, { headers: response.headers });
}

export async function recoverPayment({ payment, readOnly }) {
  // Never let the SDK select a default fetch implementation.
  check(typeof readOnly === "function" && payment.transaction === transactionId && payment.payer === payer);
  const { receipt, reissued } = await recoverReceipt(payment, {
    api: PQ402_API_BASE,
    fetch: async (url, init) => checkedRecovery(await readOnly(url, init)),
  });
  check(receipt && verifyReceipt(receipt, { network, asset: ASSET_SOL, amount, payTo, resource }).valid);
  check(receipt.fields.transaction === transactionId && receipt.fields.payer === payer &&
    receipt.fields.mode === network);

  const read = (method, params = []) => edgenetReadRpc(readOnly, method, params);
  check(await read("getGenesisHash") === genesis);
  const tx = await read("getTransaction", [transactionId, txOptions]);
  check(tx !== null && await read("getGenesisHash") === genesis);
  // Replay the buyer's saved bytes. The RPC cannot choose the transaction to verify.
  const report = verifyReadinessExecution(base64ToBytes(payment.payload.payload.transaction), tx);
  check(report.transactionId === transactionId && report.execution === "success");
  check(report.verification === "system-transfers" && report.balanceReplayVerified && report.transfers.length === 1);
  const [transfer] = report.transfers;
  check(transfer.sender === payer && transfer.recipient === payTo && transfer.lamports === amount);
  return {
    network, transactionId, slot: report.slot, amountLamports: amount, feeLamports: report.feeLamports,
    receiptRecovered: true, receiptReissued: reissued, receiptVerified: true,
    balanceReplayVerified: true, finalityVerified: false, authorizesCredit: false,
    mockPaymentRequests: 0, additionalFulfillments: 0,
  };
}

async function run(args) {
  if (args.length === 0) {
    const root = mkdtempSync(join(tmpdir(), "qavvi-pqpay-"));
    try {
      // Wait for the first process to exit before starting the second.
      const phase = (name) => JSON.parse(execFileSync(process.execPath, [entry, name, join(root, "attempt")]));
      return { drop: phase("drop"), resume: phase("resume") };
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const [phase, directory] = args;
  check(args.length === 2 && directory && !directory.startsWith("-"));
  const result = phase === "drop" ? await dropReceipt(directory)
    : phase === "resume" ? await recoverPayment(openRecovery(directory)) : null;
  check(result);
  return { transport: "offline-mock", paymentSent: false, ...result };
}

if (process.argv[1] === entry) {
  try {
    console.log(JSON.stringify(await run(process.argv.slice(2)), null, 2));
  } catch {
    console.error("Offline PQPay recovery failed. Use no arguments, drop NEW_DIR or resume DIR.");
    process.exitCode = 1;
  }
}
