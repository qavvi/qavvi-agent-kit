// Offline replay only. The mock merchant and buyer have separate records.
// Neither transport falls through to the network or accepts arbitrary requests.
import {
  closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  NETWORK_EDGENET_PQ, PQ402_API_BASE, base64ToBytes, computeTransactionId, sendPayment,
} from "@pq402xyz/sdk";
import { readPacket } from "../../cli/vote-input.mjs";
import { parseProjectJson } from "../../src/project-json.mjs";
import { genesis, publicPayment, publicRecording } from "./proof.mjs";

const buyer = "prepared.private.json";
const seller = "mock-merchant.private.json";
const { payer, transactionId, resource } = publicPayment;
const network = NETWORK_EDGENET_PQ;

function check(ok) {
  if (!ok) throw Error("Invalid PQPay replay.");
}

function syncDirectory(directory) {
  const fd = openSync(directory, constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeOnce(directory, name, value) {
  writeFileSync(join(directory, name), JSON.stringify(value), {
    mode: 0o600, flag: "wx", flush: true,
  });
  syncDirectory(directory);
}

function readPrivate(directory, name) {
  const dir = lstatSync(directory);
  check(dir.isDirectory() && dir.uid === process.getuid() && (dir.mode & 0o7777) === 0o700);
  const file = join(directory, name);
  const stat = lstatSync(file, { bigint: true });
  check(stat.isFile() && stat.uid === BigInt(process.getuid()) && (stat.mode & 0o7777n) === 0o600n);
  // readPacket opens without following links, checks the inode and rejects hard links.
  const limit = 32 * 1024;
  return parseProjectJson(readPacket(file, limit, stat), limit);
}

// Recreate the SDK envelope from the pinned public recording. Its wire already
// includes the fee payer's signature. No wallet or signing material is needed.
function prepared(proof) {
  const { accepts: [accepted], resource } = JSON.parse(proof.terms.body);
  return {
    format: "qavvi.pqpay-replay.v1", genesis, transactionId,
    paymentPayload: {
      x402Version: 2, resource, accepted,
      payload: { mode: network, payer, feePayer: accepted.extra.feePayer, transaction: proof.transaction.wire },
    },
  };
}

function restore(directory, proof) {
  const record = readPrivate(directory, buyer);
  check(isDeepStrictEqual(record, prepared(proof)));
  const { paymentPayload: payload, transactionId: transaction } = record;
  check(computeTransactionId(base64ToBytes(payload.payload.transaction)) === transaction);
  return {
    url: resource, payload, terms: payload.accepted, payer, transaction,
    receiptKey: base64ToBytes(payload.accepted.extra.receiptPublicKey),
  };
}

export async function dropReceipt(path) {
  const directory = resolve(path);
  const { proof } = publicRecording();
  // One directory per attempt. An existing attempt can only be resumed.
  mkdirSync(directory, { mode: 0o700 });
  syncDirectory(dirname(directory));
  writeOnce(directory, buyer, prepared(proof));
  const payment = restore(directory, proof);
  const dropped = Error("Mock response dropped.");
  let mockPaymentRequests = 0;
  const merchant = async (url, init) => {
    check(++mockPaymentRequests === 1);
    check(url === resource && init.method === "POST" && init.redirect === "manual");
    check(isDeepStrictEqual(JSON.parse(init.body), { paymentPayload: payment.payload }));
    // One durable mock event represents a charge and fulfillment. The client
    // gets no response, even though the merchant has recorded both.
    writeOnce(directory, seller, {
      transactionId, mockFulfillments: 1, receipt: JSON.parse(proof.answer.body).receipt,
    });
    throw dropped;
  };
  try {
    await sendPayment(payment, { fetch: merchant, credentials: "omit" });
  } catch (error) {
    if (error !== dropped) throw error;
    return { transactionId, mockPaymentRequests, responseDropped: true };
  }
  throw Error("Expected the mock response to be dropped.");
}

export function openRecovery(path) {
  const directory = resolve(path);
  const { proof } = publicRecording();
  const payment = restore(directory, proof);
  const { extra, ...offer } = payment.terms;
  // SDK recovery keeps the payment terms and omits unrelated challenge metadata.
  const requirements = { ...offer, extra: {} };
  const expected = {
    x402Version: 2, paymentRequirements: requirements,
    paymentPayload: {
      x402Version: 2, resource: { url: resource }, accepted: requirements, payload: payment.payload.payload,
    },
  };
  // This process has no route to the merchant's paid resource.
  async function readOnly(url, init) {
    check(init.method === "POST");
    const body = JSON.parse(init.body);
    if (url === PQ402_API_BASE + "/settle/recover") {
      check(init.redirect === "manual" && isDeepStrictEqual(body, expected));
      const event = readPrivate(directory, seller);
      check(event.transactionId === transactionId && event.mockFulfillments === 1);
      return Response.json({
        recovered: true, reissued: false, transaction: transactionId, network, receipt: event.receipt,
      });
    }
    check(url === "https://edgenet.solana.com" && ["getGenesisHash", "getTransaction"].includes(body.method));
    const saved = proof.rpc.find((entry) => entry.request.method === body.method);
    check(isDeepStrictEqual(body.params, saved.request.params));
    return Response.json({ ...JSON.parse(saved.body), id: body.id });
  }
  return { payment, readOnly };
}
