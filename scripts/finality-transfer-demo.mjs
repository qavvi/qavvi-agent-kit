// Maintenance and independent local replay of the synthetic settlement vector.
// LiteSVM and @solana/kit are isolated tools, never runtime SDK dependencies.
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { mkdir, writeFile, readFile } from "node:fs/promises";
import bs58 from "bs58";
import { createTransferMessage } from "../src/capsules/transfer.js";
import { finalityEpochDigest } from "../src/capsules/finality-stake.js";
import { SIMD_0772 } from "../src/capsules/finality-core.js";
import { encodeVerifiedChunks } from "../src/capsules/finality-wire.js";
import { demoRuntime } from "../cli/settlement-demo.mjs";
import { createDemoInclusion } from "./finality-fec.mjs";

const [mode, install] = process.argv.slice(2);
assert(
  install && ["--generate", "--replay"].includes(mode),
  "Use --generate or --replay with the directory containing the optional LiteSVM installation.",
);
const requireTool = createRequire(resolve(install, "package.json"));
const directory = new URL(
  "../examples/solana/settlement-demo/",
  import.meta.url,
);
const file = (name) => new URL(name + ".json", directory);
const base64 = (bytes) => Buffer.from(bytes).toString("base64");
const rawKey = (key) => key.export({ type: "spki", format: "der" });
const hash = (name) =>
  createHash("sha256")
    .update("qavvi.synthetic.settlement.v1/" + name)
    .digest();
const slot = "1250";
const shredVersion = 4242;
const genesisHash = bs58.encode(hash("genesis"));
const lamports = "10000000";

function transfer(svm) {
  const payer = generateKeyPairSync("ed25519");
  const sender = bs58.encode(rawKey(payer.publicKey).subarray(-32));
  const recipient = bs58.encode(
    rawKey(generateKeyPairSync("ed25519").publicKey).subarray(-32),
  );
  const message = createTransferMessage({
    sender,
    recipient,
    lamports,
    recentBlockhash: svm.latestBlockhash(),
    format: "v0",
  });
  const signature = sign(null, message, payer.privateKey);
  const wire = Buffer.concat([Buffer.of(1), signature, message]);
  const intent = {
    transactionId: bs58.encode(signature),
    sender,
    recipient,
    lamports,
    maxFeeLamports: "5000",
  };
  return { intent, wire };
}
function votes(blockId) {
  const keys = Array.from({ length: 3 }, () =>
    generateKeyPairSync("ml-dsa-44"),
  );
  const records = [
    [40, 20, 40],
    [32, 34, 34],
  ].map((weights, i) => ({
    genesisHash,
    epoch: String(12 + i),
    firstSlot: String(1200 + 100 * i),
    lastSlot: String(1299 + 100 * i),
    validators: keys.map(({ publicKey }, j) => ({
      voteAccount: bs58.encode(hash("validator" + j)),
      stake: String(weights[j]),
      publicKey: rawKey(publicKey).subarray(-1312),
    })),
  }));
  const trust = {
    genesisHash,
    shredVersion,
    activationEpoch: "12",
    activationSlot: "1200",
    epochDigests: records.map(finalityEpochDigest),
  };
  const message = Buffer.alloc(40);
  message.writeBigUInt64LE(BigInt(slot));
  message.set(bs58.decode(blockId), 8);
  const chunks = keys.slice(0, 2).flatMap(({ privateKey }, i) => {
    const signature = sign(null, message, {
      key: privateKey,
      context: Buffer.from("ALPENGLOW_PQF"),
    });
    return encodeVerifiedChunks(
      {
        slot,
        blockId,
        signature,
        voteAccount: records[0].validators[i].voteAccount,
      },
      shredVersion,
    );
  });
  const epochs = records.map((record) => ({
    ...record,
    validators: record.validators.map((v) => ({
      ...v,
      publicKey: base64(v.publicKey),
    })),
  }));
  const bundle = {
    revision: SIMD_0772.revision,
    epochs,
    proofs: [{ slot, blockId, epoch: "12", chunks }],
  };
  return { trust, bundle };
}

const { svm, execute } = demoRuntime(requireTool);
const existing = mode === "--replay";
const read = async (name) => JSON.parse(await readFile(file(name), "utf8"));
const installed = existing ? await read("expected") : null;
const { intent, wire } = existing
  ? { intent: installed.intent, wire: Buffer.from(installed.wire, "base64") }
  : transfer(svm);
const {
  proof: inclusion,
  blockId,
  firstShredIndex,
  entryIndex,
  transactionIndex,
} = createDemoInclusion(wire, slot, shredVersion);
const locator = {
  genesisHash,
  slot,
  blockId,
  firstShredIndex,
  entryIndex,
  transactionIndex,
};
const execution = execute(wire, intent, locator);
const replay = async (requested) => {
  assert.deepEqual(requested, locator);
  return execution;
};
console.log(
  "Synthetic LiteSVM transfer executed.",
  execution.preBalances,
  execution.postBalances,
);
const {
  issueFinalityReceipt,
  verifyFinalizedTransfer,
  verifySettlementArchive,
} = await import("../src/capsules/finality-transaction.js");
if (existing) {
  const trust = await read("trust"),
    proof = await read("proof");
  const fromReceipt = await verifySettlementArchive({
    proof,
    trust,
    expected: installed,
  });
  const fromExecution = await verifyFinalizedTransfer({
    trust,
    target: installed.target,
    bundle: proof.bundle,
    inclusion: proof.inclusion,
    wire,
    intent,
    replay,
  });
  assert.deepEqual(fromExecution.transfer, fromReceipt.transfer);
  assert.deepEqual({ ...proof.receipt.execution, wire }, execution);
  console.log(
    "Independent LiteSVM replay matches the recorded synthetic receipt.",
  );
} else {
  const { trust, bundle } = votes(blockId);
  const operator = generateKeyPairSync("ml-dsa-44");
  const replayPublicKey = rawKey(operator.publicKey).subarray(-1312);
  const target = { slot, blockId };
  const receipt = await issueFinalityReceipt({
    trust,
    target,
    bundle,
    inclusion,
    wire,
    intent,
    replay,
    replayPublicKey,
    sign: (message, context) =>
      sign(null, message, { key: operator.privateKey, context }),
  });
  const expected = {
    target,
    wire: base64(wire),
    intent,
    replayPublicKey: base64(replayPublicKey),
  };
  const proof = { bundle, inclusion, receipt };
  await verifySettlementArchive({ trust, expected, proof });
  await mkdir(directory, { recursive: true });
  for (const [name, object] of Object.entries({ trust, expected, proof }))
    await writeFile(file(name), JSON.stringify(object, null, 2) + "\n");
}
