// Run on Node 24.8+ to generate an independent, synthetic draft SIMD-0772
// test vector. Only public data is emitted. Each run uses a fresh key.
import assert from "node:assert/strict";
import { generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import bs58 from "bs58";

const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-44");
const context = Buffer.from("ALPENGLOW_PQF", "ascii");
const slot = 0x123456789abcdef0n; // Requires full u64 precision.
const blockId = randomBytes(32);
const voteAccount = randomBytes(32);
const shredVersion = 0x1234;
const message = Buffer.alloc(40);
message.writeBigUInt64LE(slot);
message.set(blockId, 8);
const signature = sign(null, message, { key: privateKey, context });
assert.equal(signature.length, 2420);
assert.ok(verify(null, message, { key: publicKey, context }, signature));
assert.equal(verify(null, message, publicKey, signature), false);

const chunks = [0, 1080, 2160].map((start, index) => {
  const header = Buffer.alloc(76);
  header[0] = 2;
  header[1] = index;
  header.writeUInt16LE(shredVersion, 2);
  header.set(message, 4);
  header.set(voteAccount, 44);
  const bytes = signature.subarray(start, start + 1080);
  return Buffer.concat([header, bytes]).toString("base64");
});
const vector = {
  source: "Synthetic SIMD-0772 vote, no cluster or validator",
  revision: "2d40958ce17c733d52a230d374ba1961734c3844",
  producer: `Node ${process.versions.node}, OpenSSL ${process.versions.openssl}`,
  context: context.toString("ascii"),
  shredVersion,
  slot: slot.toString(),
  blockId: bs58.encode(blockId),
  voteAccount: bs58.encode(voteAccount),
  messageHex: message.toString("hex"),
  publicKeyBase64: publicKey
    .export({ type: "spki", format: "der" })
    .subarray(-1312)
    .toString("base64"),
  chunksBase64: chunks,
};
console.log(JSON.stringify(vector, null, 2));
