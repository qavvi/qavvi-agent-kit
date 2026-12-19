import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  assembleFinalityVotes,
  verifyFinalityVote,
} from "../src/capsules/finality-wire.js";

// Generated independently of the SDK and Noble by scripts/finality-vector.mjs.
// The frozen public input also runs on CI's Node 22 without native ML-DSA.
const fixture = JSON.parse(
  readFileSync(new URL("fixtures/simd0772-vote.json", import.meta.url), "utf8"),
);
const publicKey = Buffer.from(fixture.publicKeyBase64, "base64");
const chunks = fixture.chunksBase64.map((s) => Buffer.from(s, "base64"));
const signature = Buffer.concat(chunks.map((chunk) => chunk.subarray(76)));

test("Capsules verifies a synthetic OpenSSL SIMD-0772 vote across three datagrams", () => {
  assert.deepEqual(
    chunks.map((part) => part.length),
    [1156, 1156, 336],
  );
  const votes = assembleFinalityVotes(
    [chunks[2], chunks[0], chunks[1]],
    fixture.shredVersion,
  );
  assert.equal(votes.length, 1);
  const [vote] = votes;
  assert.equal(vote.slot, fixture.slot);
  assert.equal(vote.blockId, fixture.blockId);
  assert.equal(vote.voteAccount, fixture.voteAccount);
  assert.deepEqual(Buffer.from(vote.signature), signature);
  assert.equal(verifyFinalityVote(vote, publicKey), true);
  const nextSlot = (BigInt(vote.slot) + 1n).toString();
  assert.throws(() =>
    verifyFinalityVote({ ...vote, slot: nextSlot }, publicKey),
  );
});

const [major, minor] = process.versions.node.split(".").map(Number);
if (major > 24 || (major === 24 && minor >= 8)) {
  test("OpenSSL verifies the exact 40-byte vote with the Alpenglow context only", () => {
    const message = Buffer.from(fixture.messageHex, "hex");
    assert.equal(message.length, 40);
    assert.equal(fixture.context, "ALPENGLOW_PQF");
    const context = Buffer.from(fixture.context, "ascii");
    const key = createPublicKey({
      type: "spki",
      format: "der",
      key: Buffer.concat([
        // SubjectPublicKeyInfo for id-ml-dsa-44 and a 1312-byte public key.
        Buffer.from("30820532300b06096086480165030403110382052100", "hex"),
        publicKey,
      ]),
    });
    assert.equal(verify(null, message, { key, context }, signature), true);
    assert.equal(verify(null, message, key, signature), false);
  });
}
