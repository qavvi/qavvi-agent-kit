// Synthetic conformance data only. Leave signed.bin, proof.json and trust
// inputs untouched. Fresh test shred signatures are outside the FEC hashes.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { createDemoInclusion } from "./finality-fec.mjs";
import { encodeFinalityFrame } from "../src/capsules/finality-capture.js";
import { buildConsensusProof } from "../src/capsules/consensus-build.js";
import {
  consensusExampleGenesis,
  verifyConsensusTransaction,
} from "../src/capsules/consensus.js";

const file = (name) =>
  new URL("../examples/solana/consensus-demo/" + name, import.meta.url);
const json = async (name) => JSON.parse(await readFile(file(name), "utf8"));
const trust = await json("trust.json");
assert.equal(trust.genesisHash, consensusExampleGenesis);
const target = await json("target.json");
const proof = await json("proof.json");
const wire = await readFile(file("signed.bin"));
const original = await verifyConsensusTransaction({
  trust,
  target,
  proof,
  wire,
});
assert.equal(original.network, "synthetic-example");

const sample = createDemoInclusion(wire, target.slot, trust.shredVersion);
assert.equal(sample.blockId, target.blockId);
assert.deepEqual(sample.proof.fecRoots, proof.inclusion.fecRoots);
const dataShreds = sample.fullDataShreds.map((s) => Buffer.from(s, "base64"));
const votes = Buffer.concat(
  proof.bundle.proofs.flatMap(({ chunks }) =>
    chunks.map((chunk) => encodeFinalityFrame(Buffer.from(chunk, "base64"))),
  ),
);
const block = {
  parentSlot: proof.inclusion.parentSlot,
  parentBlockId: proof.inclusion.parentBlockId,
  firstShredIndex: sample.firstShredIndex,
  descendant: proof.descendant,
  links: proof.links,
};
const { result } = await buildConsensusProof({
  trust,
  target,
  wire,
  epochs: proof.bundle.epochs,
  votes,
  dataShreds,
  block,
});
assert.deepEqual(result, original);
const create = (name, data) => writeFile(file(name), data, { flag: "wx" });
await create("votes.capture", votes);
await create("shreds.bin", Buffer.concat(dataShreds));
await create("block.json", JSON.stringify(block, null, 2) + "\n");
console.log(
  JSON.stringify({
    source: result.network,
    slot: result.slot,
    shreds: dataShreds.length,
  }),
);
