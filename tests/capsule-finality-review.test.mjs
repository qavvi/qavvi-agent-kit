import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import bs58 from "bs58";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { createDemoInclusion } from "../scripts/finality-fec.mjs";
import { edgenetGenesis } from "../src/capsules/edgenet.js";
import {
  createNativeEdgenetWorker,
  reviewNativeEdgenetTransfer,
} from "../src/capsules/edgenet-native.js";
import { SIMD_0772, finalityEpochDigest } from "../src/capsules/finality.js";
import { verifyReviewedFinalizedTransfer as verify } from "../src/capsules/finality-review.js";
import { encodeVerifiedChunks } from "../src/capsules/finality-wire.js";
import { createSolanaReview } from "../src/capsules/review.js";
import {
  createSolanaWorker,
  reviewSolanaTransaction,
} from "../src/capsules/solana.js";

const read = (name) =>
  JSON.parse(
    readFileSync(
      new URL("../examples/solana/" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
const hex = () => randomBytes(32).toString("hex");
// The quote and verifier are protocol doubles. All worker signatures and
// encrypted requests are real. No live hardware, RPC or funds are used.
const attest = (data) => data;
const verifyHardware = ({ quote, reportData }) =>
  Buffer.from(quote).equals(reportData);
beforeEach((t) =>
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network call."),
  ),
);

async function fixture({
  hardware = false,
  foreign = false,
  different = false,
} = {}) {
  const trust = read("settlement-demo/trust");
  const {
    intent,
    target,
    wire: encoded,
    replayPublicKey,
  } = read("settlement-demo/expected");
  const wire = Buffer.from(encoded, "base64");
  const payment = {
    trust,
    target,
    intent,
    wire,
    replayPublicKey: Buffer.from(replayPublicKey, "base64"),
    ...read("settlement-demo/proof"),
  };
  const policy = {
    genesisHash: foreign ? edgenetGenesis : trust.genesisHash,
    sender: intent.sender,
    recipient: intent.recipient,
    maxLamports: intent.lamports,
  };
  const message = wire.slice(65);
  // Same accounts and amount, but a different recent blockhash.
  const reviewed = Buffer.from(message);
  if (different) reviewed[101] ^= 1;
  const transport = await createSolanaWorker({
    seed: randomBytes(32),
    policy,
    attest: hardware ? attest : undefined,
  });
  const expectedChallenge = hex();
  const workerPin = transport.fingerprint;
  const verifier = hardware ? verifyHardware : undefined;
  try {
    const options = {
      challenge: expectedChallenge,
      policy,
      message: reviewed,
      workerPin,
      verifyHardware: verifier,
    };
    const disclosure = await reviewSolanaTransaction({ ...options, transport });
    const review = await createSolanaReview({ ...options, ...disclosure });
    return {
      payment,
      workerPin,
      review: structuredClone(review),
      expectedChallenge,
      verifyHardware: verifier,
    };
  } finally {
    transport.close();
  }
}

test("a private Capsule review links the exact settled transaction without publishing its opening", async (t) => {
  const input = await fixture();
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 600000);
  const result = await verify(input);
  assert.equal(result.reviewVerified, true);
  assert.equal(result.hardwareVerified, false);
  assert.equal(result.authorizesSigning, false);
  assert.ok(result.reviewExpiresAt < Date.now());
  assert.equal(result.settlementVerified, true);
  assert.equal(
    result.transfer.transactionId,
    input.payment.intent.transactionId,
  );
  assert.equal(result.executionSource, "pinned-replay-receipt");
  assert.ok(Object.isFrozen(result));
  const json = JSON.stringify(result);
  for (const value of [
    input.review.opening,
    input.expectedChallenge,
    input.workerPin,
    input.review.message,
  ]) {
    assert.equal(json.includes(value), false);
  }
});

test("a valid review for another network or recent blockhash fails even when the amount matches", async () => {
  for (const options of [{ foreign: true }, { different: true }]) {
    await assert.rejects(verify(await fixture(options)), /review and settled/);
  }
});

test("the review cannot supply its own worker pin, challenge or hardware policy", async () => {
  const input = await fixture();
  for (const patch of [
    { workerPin: hex() },
    { workerPin: undefined },
    { expectedChallenge: hex() },
    { expectedChallenge: undefined },
    { review: { ...input.review, opening: hex() } },
    { verifyHardware },
    { authorizesSigning: true },
  ])
    await assert.rejects(verify({ ...input, ...patch }));
  const damaged = structuredClone(input);
  damaged.payment.receipt.execution.postBalances[0] = "0";
  await assert.rejects(verify(damaged));
});

test("attested review requires the independent callback and snapshots payment and private inputs", async () => {
  const input = await fixture({ hardware: true });
  await assert.rejects(verify({ ...input, verifyHardware: undefined }));
  await assert.rejects(verify({ ...input, verifyHardware: () => false }));
  const checked = verify(input);
  input.review.opening = hex();
  input.payment.wire.fill(0);
  input.payment.intent.lamports = "1";
  const result = await checked;
  assert.equal(result.hardwareVerified, true);
  assert.equal(result.reviewVerified, true);
  assert.equal(result.executionCommittedByBlock, false);
});

test("a local replay receives only the public position and cannot replace the historical review", async () => {
  const input = await fixture();
  const { replayPublicKey, receipt, ...payment } = input.payment;
  const archived = receipt.execution;
  const result = await verify({
    ...input,
    payment: {
      ...payment,
      replay(location) {
        assert.deepEqual(Object.keys(location).sort(), [
          "blockId",
          "entryIndex",
          "firstShredIndex",
          "genesisHash",
          "slot",
          "transactionIndex",
        ]);
        return { ...archived, wire: Buffer.from(archived.wire, "base64") };
      },
    },
  });
  assert.equal(result.executionSource, "trusted-local-replay");
  assert.equal(result.reviewVerified, true);
});

// Test the native guest with archived wire bytes in a newly generated
// synthetic block. The votes and replay do not attest a real Edgenet slot.
async function nativeFixture(t) {
  const sample = read("edgenet-ml-dsa-transfer");
  const wire = Buffer.from(sample.record.transaction[0], "base64");
  const slot = "1250";
  const shredVersion = 4242;
  const { proof: inclusion, blockId } = createDemoInclusion(
    wire,
    slot,
    shredVersion,
  );
  const target = { slot, blockId };
  const { publicKey, secretKey } = ml_dsa44.keygen();
  const voteAccount = bs58.encode(randomBytes(32));
  const records = [12, 13].map((i) => ({
    epoch: String(i),
    genesisHash: edgenetGenesis,
    firstSlot: String(i * 100),
    lastSlot: String(i * 100 + 99),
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
  secretKey.fill(0);
  const chunks = encodeVerifiedChunks(
    { ...target, voteAccount, signature },
    shredVersion,
  );
  const epochs = records.map((record) => ({
    ...record,
    validators: [
      {
        ...record.validators[0],
        publicKey: Buffer.from(publicKey).toString("base64"),
      },
    ],
  }));
  const intent = {
    sender: sample.sender,
    recipient: sample.recipient,
    lamports: "1000000",
    transactionId: sample.transactionId,
    maxFeeLamports: "5000",
  };
  const payment = {
    trust,
    target,
    wire,
    intent,
    inclusion,
    bundle: {
      revision: SIMD_0772.revision,
      epochs,
      proofs: [{ epoch: "12", ...target, chunks }],
    },
    replay: (position) => ({
      ...position,
      wire,
      retained: true,
      err: null,
      feeLamports: "5000",
      preBalances: ["2000000", "0", "1"],
      postBalances: ["995000", "1000000", "1"],
    }),
  };
  const transport = await createNativeEdgenetWorker({
    seed: randomBytes(32),
    walletPolicy: true,
    attest,
  });
  t.after(() => transport.close());
  const workerPin = transport.fingerprint;
  const expectedChallenge = hex();
  const { review } = await reviewNativeEdgenetTransfer({
    message: wire.subarray(0, 164),
    policy: {
      genesisHash: edgenetGenesis,
      sender: intent.sender,
      recipient: intent.recipient,
      maxLamports: intent.lamports,
    },
    workerPin,
    verifyHardware,
    transport,
    store: {
      issue: () => expectedChallenge,
      consume: (n) => n === expectedChallenge,
    },
    connection: {
      getGenesisHash: () => edgenetGenesis,
      isBlockhashValid: () => ({ value: true, context: { slot: 1250 } }),
    },
  });
  return { payment, review, workerPin, verifyHardware, expectedChallenge };
}

test("native Edgenet review checks the exact v2 message and nonce with no projection fallback", async (t) => {
  const input = await nativeFixture(t);
  const result = await verify(input);
  assert.equal(result.transfer.signatureScheme, "ML-DSA-44");
  assert.equal(result.reviewVerified, true);
  assert.equal(result.hardwareVerified, true);
  assert.equal(result.networkActivationVerified, false);
  for (const patch of [
    { expectedChallenge: hex() },
    { verifyHardware: undefined },
    { verifyHardware: () => false },
    {
      review: {
        ...input.review,
        version: "qavvi.edgenet.v2.system-transfer.review.v1",
      },
    },
    { review: { ...input.review, opening: hex() } },
  ])
    await assert.rejects(verify({ ...input, ...patch }));
});
