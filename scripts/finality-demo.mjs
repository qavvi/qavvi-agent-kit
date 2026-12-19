// Run with Node 24.8+ to regenerate this synthetic, offline conformance sample.
// Each invocation replaces all three demo files. Private keys stay in memory.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import bs58 from "bs58";
import {
  SIMD_0772,
  createFinalityVerifier,
  finalityEpochDigest,
} from "../src/capsules/finality.js";

const synthetic = (label) =>
  createHash("sha256")
    .update("qavvi-simd0772-synthetic-demo:" + label)
    .digest();
const genesisHash = bs58.encode(synthetic("genesis"));
const shredVersion = 4242;
const context = Buffer.from("ALPENGLOW_PQF", "ascii");
const alice = generateKeyPairSync("ml-dsa-44");
const bob = generateKeyPairSync("ml-dsa-44");
const rotated = generateKeyPairSync("ml-dsa-44");
const carol = generateKeyPairSync("ml-dsa-44");
// The registration submitted in epoch 10 becomes effective in epoch 12.
const keys = (i) => [alice, i < 2 ? bob : rotated, carol];
const weights = [
  [40, 20, 40],
  [35, 25, 40],
  [38, 23, 39],
  [41, 27, 32],
];
const epochs = weights.map((stakes, i) => ({
  genesisHash,
  epoch: String(10 + i),
  firstSlot: String(1000 + 100 * i),
  lastSlot: String(1099 + 100 * i),
  validators: keys(i).map(({ publicKey }, j) => ({
    voteAccount: bs58.encode(synthetic("vote-" + j)),
    stake: String(stakes[j]),
    publicKey: publicKey
      .export({ type: "spki", format: "der" })
      .subarray(-1312),
  })),
}));

const trust = {
  genesisHash,
  shredVersion,
  activationEpoch: "10",
  activationSlot: "1010",
  epochDigests: epochs.map(finalityEpochDigest),
};

function proof(i, voters) {
  const record = epochs[i];
  const slot = String(1050 + 100 * i);
  const block = synthetic("block-" + slot);
  const message = Buffer.alloc(40);
  message.writeBigUInt64LE(BigInt(slot));
  message.set(block, 8);
  const chunks = voters.flatMap((j) => {
    const { privateKey, publicKey } = keys(i)[j];
    const signature = sign(null, message, { key: privateKey, context });
    assert.equal(signature.length, 2420);
    assert.ok(verify(null, message, { key: publicKey, context }, signature));
    return [0, 1080, 2160].map((start, index) => {
      const header = Buffer.alloc(76);
      header[0] = 2;
      header[1] = index;
      header.writeUInt16LE(shredVersion, 2);
      header.set(message, 4);
      header.set(bs58.decode(record.validators[j].voteAccount), 44);
      return Buffer.concat([header, signature.subarray(start, start + 1080)]);
    });
  });
  return { epoch: record.epoch, slot, blockId: bs58.encode(block), chunks };
}

// Votes for epoch 12 arrive before epoch 11. No finality across the gap.
const proofs = [proof(0, [0, 1]), proof(2, [0, 1]), proof(1, [1, 2])];
const target = { slot: proofs[1].slot, blockId: proofs[1].blockId };
const verifier = createFinalityVerifier(trust);
epochs.forEach(verifier.addEpoch);
const first = verifier.submitChunks(proofs[0]);
assert.equal(first.current.signed, "60");
assert.equal(first.next.signed, "60");
assert.ok(verifier.submitChunks(proofs[1]).directProofVerified);
assert.equal(verifier.status().missingEpoch, "11");
assert.throws(() => verifier.verifyBlock(target));
verifier.submitChunks(proofs[2]);
assert.equal(verifier.verifyBlock(target).kind, "direct");

const bundle = {
  revision: SIMD_0772.revision,
  epochs: epochs.map((record) => ({
    ...record,
    validators: record.validators.map((v) => ({
      ...v,
      publicKey: v.publicKey.toString("base64"),
    })),
  })),
  proofs: proofs.map((p) => ({
    ...p,
    chunks: p.chunks.map((c) => c.toString("base64")),
  })),
};
const dir = new URL("../examples/solana/finality-demo/", import.meta.url);
await mkdir(dir, { recursive: true });
for (const [name, value] of Object.entries({ bundle, target, trust })) {
  await writeFile(
    new URL(name + ".json", dir),
    JSON.stringify(value, null, 2) + "\n",
  );
}
