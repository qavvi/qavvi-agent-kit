import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { inspectTypedTransaction } from "@qavvi/capsules/typed-signers";
import {
  encodeTypedSignature,
  getAddressEncoder,
  getTransactionDecoder,
  getTransactionEncoder,
  getTypedSignerAddress,
  ML_DSA_44_SIGNATURE_SCHEME,
} from "@solana/kit";
import mixed from "./fixtures/mixed.json" with { type: "json" };

test("Reproduce the Pay Kit v2 fee payer co-signing vector", async t => {
  // Public, synthetic fixture only. Never fund this address.
  const seed = Uint8Array.from({ length: 32 }, (_, i) => i);
  const xi = createHash("sha256").update("solana-ml-dsa-44-key-derive-v1").update(seed).digest();
  const { publicKey, secretKey } = ml_dsa44.keygen(xi);
  const scheme = ML_DSA_44_SIGNATURE_SCHEME;
  const [payer, bump] = await getTypedSignerAddress({ publicKey, scheme });
  const row = mixed.find(r => r.name === "original");
  assert.equal(payer, row.payer);

  const decoder = getTransactionDecoder();
  const encoder = getTransactionEncoder();
  const original = decoder.decode(Uint8Array.from(Buffer.from(row.wireBase64, "base64")));
  const partial = encoder.encode({
    ...original, signatures: { ...original.signatures, [payer]: null },
  });
  assert.equal(partial.length, 326);
  const tx = decoder.decode(partial);
  assert.equal(tx.signatures[payer], null);
  const signature = ml_dsa44.sign(tx.messageBytes, secretKey, {
    context: getAddressEncoder().encode(payer),
    extraEntropy: false,
  });
  const slot = encodeTypedSignature({ bump, publicKey, scheme, signature });
  const signed = encoder.encode({ ...tx, signatures: { ...tx.signatures, [payer]: slot } });
  const [first, sender] = Object.keys(original.signatures);
  assert.equal(first, payer);
  assert.deepEqual(decoder.decode(signed).signatures[sender], original.signatures[sender]);
  assert.equal(signed.length, 3995);
  assert.equal(inspectTypedTransaction(signed).signaturesVerified, true);
  const hash = createHash("sha256").update(signed).digest("hex");
  assert.equal(hash, "27c8565950871dee79429d172b1e73cbc3a291d27bc8c3076656b18995e8c5fd");
  t.diagnostic("Partial wire (base64) " + Buffer.from(partial).toString("base64"));
  t.diagnostic("Signed wire (SHA-256) " + hash);
});
