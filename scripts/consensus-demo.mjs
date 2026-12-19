// Run with Node 24.8+ to regenerate this synthetic, offline conformance sample.
// Each invocation replaces the sample transaction and proofs. Private keys stay in memory.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import bs58 from "bs58";
import {
  SIMD_0772,
  deriveParentCommitment,
  verifyConsensusTransaction,
  finalityEpochDigest,
} from "../src/capsules/finality.js";

const synthetic = (label) =>
  createHash("sha256")
    .update("qavvi:consensus-fixture:v1:" + label)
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

import { createDemoInclusion } from "./finality-fec.mjs";
import {
  buildEdgenetTransfer,
  assembleEdgenetTransfer,
} from "../src/capsules/edgenet.js";
import { deriveMlDsa44Address } from "../src/capsules/typed-signers.js";
import { encodeVerifiedChunks } from "../src/capsules/finality-wire.js";

function payment() {
  const keys = generateKeyPairSync("ml-dsa-44");
  const publicKey = keys.publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-1312);
  const sender = deriveMlDsa44Address(publicKey).address;
  const message = buildEdgenetTransfer({
    sender,
    recipient: bs58.encode(synthetic("recipient")),
    lamports: "1000000",
    blockhash: bs58.encode(synthetic("blockhash")),
  });
  const signature = sign(null, message, {
    key: keys.privateKey,
    context: bs58.decode(sender),
  });
  return assembleEdgenetTransfer({ message, publicKey, signature });
}
const wire = payment();
const { proof: inclusion, blockId } = createDemoInclusion(
  Buffer.from(wire),
  "1200",
  shredVersion,
);
const target = { slot: "1200", blockId };
function child(slot, parent) {
  const data = {
    parentSlot: parent.slot,
    parentBlockId: parent.blockId,
    fecRoots: [0, 1, 2].map((i) => bs58.encode(synthetic(slot + "-fec-" + i))),
  };
  return { slot, blockId: deriveParentCommitment(data), ...data };
}
const mid = child("1202", target);
const head = child("1204", mid);
const descendant = { slot: head.slot, blockId: head.blockId };

function votes(i, { slot, blockId }, voters) {
  const message = Buffer.alloc(40);
  message.writeBigUInt64LE(BigInt(slot));
  message.set(bs58.decode(blockId), 8);
  const chunks = voters.flatMap((j) => {
    const { privateKey, publicKey } = keys(i)[j];
    const voteAccount = epochs[i].validators[j].voteAccount;
    const signature = sign(null, message, { key: privateKey, context });
    assert.ok(verify(null, message, { key: publicKey, context }, signature));
    return encodeVerifiedChunks(
      { slot, blockId, voteAccount, signature },
      shredVersion,
    );
  });
  return { epoch: epochs[i].epoch, slot, blockId, chunks };
}
const bundle = {
  revision: SIMD_0772.revision,
  epochs: epochs.map((epoch) => ({
    ...epoch,
    validators: epoch.validators.map((v) => ({
      ...v,
      publicKey: v.publicKey.toString("base64"),
    })),
  })),
  proofs: [
    votes(
      0,
      { slot: "1050", blockId: bs58.encode(synthetic("previous")) },
      [0, 1],
    ),
    votes(2, descendant, [0, 1]),
    votes(
      1,
      { slot: inclusion.parentSlot, blockId: inclusion.parentBlockId },
      [1, 2],
    ),
  ],
};
const proof = { bundle, inclusion, descendant, links: [head, mid] };
const result = await verifyConsensusTransaction({ wire, trust, target, proof });
assert.equal(result.kind, "ancestor");
assert.equal(result.network, "synthetic-example");
assert.equal(result.parentLinks, 2);
const dir = new URL("../examples/solana/consensus-demo/", import.meta.url);
await mkdir(dir, { recursive: true });
for (const [name, item] of Object.entries({ proof, trust, target }))
  await writeFile(
    new URL(name + ".json", dir),
    JSON.stringify(item, null, 2) + "\n",
  );
await writeFile(new URL("signed.bin", dir), wire);
