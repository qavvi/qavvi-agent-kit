import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { createDemoInclusion } from "../scripts/finality-fec.mjs";
import { edgenetGenesis } from "../src/capsules/edgenet.js";
import { SIMD_0772 } from "../src/capsules/finality-core.js";
import { finalityEpochDigest } from "../src/capsules/finality-stake.js";
import { encodeVerifiedChunks } from "../src/capsules/finality-wire.js";
import {
  issueFinalityReceipt,
  verifyFinalizedTransaction,
  verifyFinalizedTransfer,
  verifySettlementArchive,
} from "../src/capsules/finality-transaction.js";

// Only the signed transfer bytes come from Edgenet. Use the genesis expected
// by that transfer profile, but fabricate the slot, block, stake, vote, bank
// output and operator key here. This cannot prove historical Edgenet finality.
const sample = JSON.parse(
  readFileSync(
    new URL("../examples/solana/edgenet-ml-dsa-transfer.json", import.meta.url),
    "utf8",
  ),
);
const signed = Buffer.from(sample.record.transaction[0], "base64");
const intent = Object.freeze({
  transactionId:
    "5f106b7314e9fca327378d3152627dc1067c07ea6b8dea9d8da6f4146e7d20b1",
  sender: "mfeFx1xvbVUbfvfSfYzjpMP8cW4WPPfhPuP7X16gNzm",
  recipient: "GPhc7rtrhjXVojvzoiV1F2GnAoUcQA1XhvNV3A9iABF5",
  lamports: "1000000",
  maxFeeLamports: "5000",
});
const slot = "1250";
const shredVersion = 4242;
const encode = (bytes) => Buffer.from(bytes).toString("base64");

beforeEach((t) =>
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network call."),
  ),
);

function fixture(wire = Buffer.from(signed)) {
  const { proof, blockId } = createDemoInclusion(wire, slot, shredVersion);
  const target = { slot, blockId };
  const voteAccount = bs58.encode(Buffer.alloc(32, 7));
  const { publicKey, secretKey } = ml_dsa44.keygen();
  try {
    const records = [12, 13].map((epoch) => ({
      epoch: String(epoch),
      genesisHash: edgenetGenesis,
      firstSlot: String(epoch * 100),
      lastSlot: String(epoch * 100 + 99),
      validators: [{ voteAccount, stake: "100", publicKey }],
    }));
    const trust = {
      genesisHash: edgenetGenesis,
      shredVersion,
      activationEpoch: "12",
      activationSlot: "1200",
      epochDigests: records.map(finalityEpochDigest),
    };
    const message = Buffer.alloc(40);
    message.writeBigUInt64LE(BigInt(slot));
    message.set(bs58.decode(blockId), 8);
    const signature = ml_dsa44.sign(message, secretKey, {
      context: Buffer.from("ALPENGLOW_PQF"),
    });
    const chunks = encodeVerifiedChunks(
      { ...target, voteAccount, signature },
      shredVersion,
    );
    const bundle = {
      revision: SIMD_0772.revision,
      epochs: records.map((row) => ({
        ...row,
        validators: [{ ...row.validators[0], publicKey: encode(publicKey) }],
      })),
      proofs: [{ ...target, epoch: "12", chunks }],
    };
    return { target, trust, bundle, inclusion: proof, wire };
  } finally {
    secretKey.fill(0);
  }
}

async function replay(location) {
  return {
    ...location,
    wire: Buffer.from(signed),
    retained: true,
    err: null,
    feeLamports: "5000",
    preBalances: ["2000000", "0", "1"],
    postBalances: ["995000", "1000000", "1"],
  };
}

test("archived ML-DSA-44 transfer in a synthetic block separates byte inclusion from replay settlement", async () => {
  assert.equal(signed.length, 3898);
  assert.notEqual(slot, String(sample.record.slot));
  const options = fixture();
  const included = await verifyFinalizedTransaction(options);
  assert.deepEqual(included.location, {
    genesisHash: edgenetGenesis,
    ...options.target,
    firstShredIndex: 32,
    entryIndex: 0,
    transactionIndex: 0,
  });
  assert.equal(included.transactionInclusionVerified, true);
  assert.equal(included.executionVerified, false);
  assert.equal(included.settlementVerified, false);
  assert.equal(included.networkActivationVerified, false);
  const settled = await verifyFinalizedTransfer({ ...options, intent, replay });
  assert.equal(settled.executionSource, "trusted-local-replay");
  assert.equal(settled.executionCommittedByBlock, false);
  assert.equal(settled.networkActivationVerified, false);
  assert.equal(settled.settlementVerified, true);
  assert.deepEqual(settled.transfer, {
    kind: "sol-transfer",
    format: "edgenet-v2",
    signatureScheme: "ML-DSA-44",
    transactionId: intent.transactionId,
    sender: intent.sender,
    recipient: intent.recipient,
    lamports: "1000000",
    feeLamports: "5000",
    payerDebitLamports: "1005000",
    recipientCreditLamports: "1000000",
  });
});

test("changed typed bytes, inconsistent shred evidence and a missing vote stop before execution", async () => {
  const options = fixture();
  let calls = 0;
  async function counted(location) {
    calls++;
    return replay(location);
  }
  const wire = Buffer.from(signed);
  wire[wire.length - 1] ^= 1;
  const inclusion = structuredClone(options.inclusion);
  const shred = Buffer.from(inclusion.dataShreds[3], "base64");
  shred[99] ^= 1;
  inclusion.dataShreds[3] = encode(shred);
  const bundle = structuredClone(options.bundle);
  bundle.proofs[0].chunks.pop();
  for (const patch of [{ wire }, { inclusion }, { bundle }]) {
    await assert.rejects(
      verifyFinalizedTransfer({
        ...options,
        ...patch,
        intent,
        replay: counted,
      }),
    );
  }
  assert.equal(calls, 0);
});

test("a typed transaction must be retained, successful and consistent with the expected checkout", async () => {
  const options = fixture();
  for (const patch of [
    { retained: false },
    { err: "failed" },
    { slot: String(sample.record.slot) },
    { firstShredIndex: 0 },
    { postBalances: ["995000", "999999", "1"] },
  ]) {
    await assert.rejects(
      verifyFinalizedTransfer({
        ...options,
        intent,
        replay: async (location) => ({ ...(await replay(location)), ...patch }),
      }),
    );
  }
  await assert.rejects(
    verifyFinalizedTransfer({
      ...options,
      replay,
      intent: { ...intent, maxFeeLamports: "4999" },
    }),
  );
  await assert.rejects(
    verifyFinalizedTransfer({
      ...options,
      replay,
      intent: { ...intent, transactionId: "0".repeat(64) },
    }),
  );
});

test("a synthetic typed settlement archive requires an independently pinned operator signature", async () => {
  const options = fixture();
  const { target, wire, trust, bundle, inclusion } = options;
  const { publicKey, secretKey } = ml_dsa44.keygen();
  let receipt;
  try {
    receipt = await issueFinalityReceipt({
      ...options,
      intent,
      replay,
      replayPublicKey: publicKey,
      sign: (message, context) =>
        ml_dsa44.sign(message, secretKey, { context }),
    });
  } finally {
    secretKey.fill(0);
  }
  const expected = {
    target,
    wire: encode(wire),
    intent,
    replayPublicKey: encode(publicKey),
  };
  const proof = JSON.parse(JSON.stringify({ bundle, inclusion, receipt }));
  const result = await verifySettlementArchive({ trust, expected, proof });
  assert.equal(result.executionSource, "pinned-replay-receipt");
  assert.equal(result.networkActivationVerified, false);
  assert.equal(result.executionCommittedByBlock, false);
  assert.equal(result.transfer.signatureScheme, "ML-DSA-44");
  assert.equal(result.transfer.transactionId, intent.transactionId);
  assert.equal(result.settlementVerified, true);
  // The balance deltas still match. Only the operator signature catches the edit.
  proof.receipt.execution.preBalances[1] = "1";
  proof.receipt.execution.postBalances[1] = "1000001";
  await assert.rejects(
    verifySettlementArchive({ trust, expected, proof }),
    /signature/i,
  );
});

test("even a matching block, vote and replay cannot authorize an invalid typed signature", async () => {
  // The v2 transaction ID commits to the message. Changing the signature
  // leaves that ID intact. The settlement verifier must check both.
  const wire = Buffer.from(signed);
  wire[wire.length - 1] ^= 1;
  const options = fixture(wire);
  const included = await verifyFinalizedTransaction(options);
  assert.equal(included.transactionInclusionVerified, true);
  assert.equal(included.settlementVerified, false);
  await assert.rejects(
    verifyFinalizedTransfer({
      ...options,
      intent,
      replay: async (location) => ({ ...(await replay(location)), wire }),
    }),
  );
});
