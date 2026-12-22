import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  getTypedSignerAddress,
  ML_DSA_44_SIGNATURE_SCHEME,
} from "@solana/kit";
import { inspectTypedTransaction } from "@qavvi/capsules/typed-signers";
import recorded from "./fixtures/edgenet.json" with { type: "json" };
import mixed from "./fixtures/mixed.json" with { type: "json" };

const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const unpack = s => Uint8Array.from(Buffer.from(s, "base64"));

async function compare(row, schemes) {
  const wire = unpack(row.wireBase64);
  const q = inspectTypedTransaction(wire);
  assert.equal(q.signaturesVerified, true);
  assert.equal(q.transactionBytes, row.bytes);
  assert.equal(q.messageBytes, row.messageLength);
  assert.equal(q.feePayer.address, row.payer);
  assert.deepEqual(q.signers.map(s => s.scheme), schemes);
  if (row.wireSha256) assert.equal(sha(wire), row.wireSha256);

  const tx = getTransactionDecoder().decode(wire);
  const message = getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
  assert.equal(message.version, 2);
  assert.equal(message.header.numSignerAccounts, schemes.length);
  assert.equal(tx.messageBytes.length, row.messageLength);
  assert.equal(sha(tx.messageBytes), q.messageSha256);
  const expectedAddresses = q.signers.map(s => s.address);
  assert.deepEqual(message.staticAccounts.slice(0, schemes.length), expectedAddresses);
  assert.deepEqual(Object.keys(tx.signatures), expectedAddresses);
  const payer = tx.signatures[row.payer];
  assert.equal(payer[0], ML_DSA_44_SIGNATURE_SCHEME);
  // SIMD-0759 places the public key after the scheme and bump.
  const [address, bump] = await getTypedSignerAddress({
    scheme: payer[0], publicKey: payer.slice(2, 2 + 1312),
  });
  assert.equal(address, row.payer);
  assert.equal(bump, q.feePayer.bump);
  assert.equal(payer[1], bump);
  const messageBytes = getCompiledTransactionMessageEncoder().encode(message);
  assert.deepEqual(messageBytes, tx.messageBytes);
  assert.deepEqual(getTransactionEncoder().encode({ ...tx, messageBytes }), wire);
  return { messageBytes, wire };
}

test("32 Edgenet benchmark transactions and one separately recorded transfer", async () => {
  assert.equal(recorded.length, 33);
  assert.equal(new Set(recorded.map(r => r.id)).size, recorded.length);
  assert.equal(new Set(recorded.map(r => r.wireBase64)).size, recorded.length);
  for (const row of recorded) {
    await compare(row, ["ML-DSA-44"]).catch(e => {
      throw new Error("Record " + row.id, { cause: e });
    });
  }
});

test("Three synthetic transfers with an ML-DSA-44 fee payer and an Ed25519 sender", async () => {
  assert.deepEqual(mixed.map(r => r.name), ["original", "resigned", "refreshed"]);
  const [original, resigned, refreshed] = await Promise.all(
    mixed.map(row => compare(row, ["ML-DSA-44", "Ed25519"])),
  );
  assert.deepEqual(original.messageBytes, resigned.messageBytes);
  assert.notDeepEqual(original.wire, resigned.wire);
  assert.notDeepEqual(original.messageBytes, refreshed.messageBytes);
});
