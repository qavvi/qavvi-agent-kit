#!/usr/bin/env node
// Read-only. No wallet, RPC override or transaction submission.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { createTransferMessage } from "../../src/capsules/transfer.js";
import { edgenetReadRpc } from "../../src/capsules/devnet-rpc.js";
import { edgenetGenesis } from "../../src/capsules/edgenet.js";
import {
  inspectEdgenetSettlement,
  verifyEdgenetSettlement,
} from "../../src/capsules/edgenet-settlement.js";

// Independent pins for this particular transfer. A different valid transfer
// should never pass as the one recorded here.
const source = "Bpbkhvdf3Cz3F3kThHZWeyTf4gUZZALJpxo6BmiQHF9N";
const sender = "mfeFx1xvbVUbfvfSfYzjpMP8cW4WPPfhPuP7X16gNzm";
const recipient = "GPhc7rtrhjXVojvzoiV1F2GnAoUcQA1XhvNV3A9iABF5";
const migrationId =
  "4cw45Fn61hLdXYpR6q6Y9jAdTngHgkKQWW3aREykpewNN27sJf2DV2cHPLcwy7qoPqyGLw7Y8uLtZQmXecVFCpzj";
const transactionId =
  "5f106b7314e9fca327378d3152627dc1067c07ea6b8dea9d8da6f4146e7d20b1";
const lamports = "1000000";

function checkFunding(record) {
  assert.equal(record?.slot, 555480);
  assert.equal(record.version, "legacy");
  const [encoded, encoding] = record.transaction;
  const wire = Buffer.from(encoded, "base64");
  assert.equal(encoding, "base64");
  assert.equal(wire.toString("base64"), encoded);
  assert.equal(wire[0], 1);
  const signature = wire.subarray(1, 65);
  const message = wire.subarray(65);
  assert.equal(bs58.encode(signature), migrationId);
  const canonical = createTransferMessage({
    sender: source,
    recipient: sender,
    lamports: "2000000",
    format: "legacy",
    recentBlockhash: bs58.encode(message.subarray(100, 132)),
  });
  assert.ok(message.equals(canonical));
  assert.ok(
    ed25519.verify(signature, canonical, bs58.decode(source), {
      zip215: false,
    }),
  );
  assert.equal(record.meta.err, null);
  assert.deepEqual(record.meta.status, { Ok: null });
  assert.equal(record.meta.fee, 5000);
  assert.deepEqual(record.meta.preBalances, [3000000, 0, 1]);
  assert.deepEqual(record.meta.postBalances, [995000, 2000000, 1]);
}

function checkNative(result) {
  assert.equal(result.slot, 555506);
  assert.equal(result.feePayer, sender);
  assert.equal(result.feePayerScheme, "ML-DSA-44");
  assert.equal(result.feeLamports, 5000);
  assert.equal(result.payerDebitLamports, 1005000);
  assert.equal(result.recipientCreditLamports, 1000000);
}
// Optional operator check for slot 555506. Never print private input or
// exception details. Historical evidence cannot authorize another payment.
async function verifyOpening(wire) {
  if (process.stdin.isTTY) throw Error("Expected redirected input");
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 65536) throw Error("Oversized review");
    chunks.push(chunk);
  }
  const { policy, review } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  assert.deepEqual(policy, {
    genesisHash: edgenetGenesis,
    sender,
    recipient,
    maxLamports: lamports,
  });
  const { verifyWithQavvi } =
    await import("../../src/capsules/edgenet-review.js");
  const evidence = await verifyWithQavvi({
    message: new Uint8Array(wire.subarray(0, 164)),
    policy,
    review,
  });
  assert.equal(
    evidence.receiptSha256,
    "cbc4b171d5243bea748953481b8b99db0c768a07eb1ee2a12ec08c3c1c9218c9",
  );
  return evidence;
}

async function verify(live, checkReview) {
  const proof = JSON.parse(
    readFileSync(
      new URL("./edgenet-ml-dsa-transfer.json", import.meta.url),
      "utf8",
    ),
  );
  for (const [name, expected] of Object.entries({
    network: "edgenet",
    genesisHash: edgenetGenesis,
    source,
    sender,
    recipient,
    migrationId,
    transactionId,
    lamports,
  }))
    assert.equal(proof[name], expected);
  checkFunding(proof.migration);
  const wire = Buffer.from(proof.record.transaction[0], "base64");
  const expected = { transactionId, wire, sender, recipient, lamports };
  const snapshot = inspectEdgenetSettlement(proof.record, expected);
  checkNative(snapshot);
  assert.deepEqual(proof.record.meta.preBalances, [2000000, 0, 1]);
  assert.deepEqual(proof.record.meta.postBalances, [995000, 1000000, 1]);
  if (live) {
    const settlement = await verifyEdgenetSettlement(expected);
    assert.deepEqual(settlement, { ...snapshot, finalized: true });
    const funding = await edgenetReadRpc(fetch, "getTransaction", [
      migrationId,
      {
        encoding: "base64",
        maxSupportedTransactionVersion: 2,
        commitment: "finalized",
      },
    ]);
    checkFunding(funding);
    assert.deepEqual(funding.transaction, proof.migration.transaction);
  }
  const evidence = checkReview ? await verifyOpening(wire) : undefined;
  console.log(
    JSON.stringify(
      {
        network: "edgenet",
        genesisHash: edgenetGenesis,
        verification: live ? "finalized-rpc" : "offline-snapshot",
        funding: {
          slot: proof.migration.slot,
          scheme: "Ed25519",
          signatureVerified: true,
          lamports: "2000000",
          feeLamports: 5000,
          transactionId: migrationId,
        },
        native: { ...snapshot, finalized: live, signatures: 1 },
        privateReviewChecked: evidence?.hardwareVerified === true,
        evidence,
      },
      null,
      2,
    ),
  );
}

const args = process.argv.slice(2);
if (
  new Set(args).size !== args.length ||
  args.some((arg) => !["--settlement", "--private-review"].includes(arg))
) {
  console.error(
    "Usage: qavvi-verify-edgenet [--settlement] [--private-review < opening.private.json]",
  );
  process.exitCode = 2;
} else {
  try {
    await verify(
      args.includes("--settlement"),
      args.includes("--private-review"),
    );
  } catch (error) {
    console.error(
      "Edgenet verification failed.",
      error.code === "QAVVI_NOT_FINALIZED"
        ? "Finalized transaction unavailable."
        : args.includes("--private-review")
          ? "Check the private opening and attestation availability."
          : error.message.slice(0, 160),
    );
    process.exitCode = 1;
  }
}
