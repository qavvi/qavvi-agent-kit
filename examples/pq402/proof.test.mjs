import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import {
  verifyQavviReviewBinding,
  generateMlDsa65Keypair,
} from "@pq402xyz/sdk";
import { runLab } from "./lab.mjs";
import { verifyMerchantProof, verifySoftwareExample } from "./proof.mjs";

for (const asset of ["SOL", "USDC"]) {
  for (const split of [false, true]) {
    test(
      asset +
        (split ? " split" : "") +
        " binds every share without claiming execution",
      async () => {
        let calls = 0;
        const { proof, invoice, softwarePin, reservation } = await runLab({
          asset,
          split,
          onWallet: () => calls++,
        });
        const verified = await verifySoftwareExample(
          proof,
          invoice,
          softwarePin,
        );
        assert.equal(calls, 1);
        assert.equal(reservation.binding, proof.authorization.hash);
        assert.equal(
          reservation.remaining,
          String(50000n - BigInt(invoice.amount)),
        );
        assert.equal(verified.verifiedReviews, split ? 2 : 1);
        assert.equal(verified.exactWireVerified, true);
        assert.equal(verified.transactionSigner, "Ed25519");
        for (const field of [
          "hardwareVerified",
          "postQuantumTransaction",
          "authorizesCredit",
          "authorizesSigning",
          "settlementVerified",
          "finalityVerified",
        ])
          assert.equal(verified[field], false);
        if (split) {
          const changed = structuredClone(invoice);
          changed.splits[0].amount = "1";
          await assert.rejects(
            verifySoftwareExample(proof, changed, softwarePin),
            /splits/,
          );
          proof.evidence.reviews.pop();
          await assert.rejects(
            verifySoftwareExample(proof, invoice, softwarePin),
          );
        }
      },
    );
  }
}

test("a valid PQ402 binding alone cannot establish the reviewer's identity or hardware", async () => {
  const { proof, invoice } = await runLab();
  const binding = verifyQavviReviewBinding({
    ...proof,
    receiptKey: invoice.receiptKey,
    transaction: proof.signedTransaction,
  });
  assert.ok(
    binding.valid && binding.transactionChecked && binding.challengeChecked,
  );
  await assert.rejects(
    verifySoftwareExample(proof, invoice, randomBytes(32).toString("hex")),
  );
  await assert.rejects(
    verifyMerchantProof(proof, invoice),
    /Unexpected Capsule worker/,
  );
});

test("the invoice pins merchant terms, independent authorization and receipt keys", async () => {
  const { proof, invoice, softwarePin } = await runLab();
  const foreign = generateMlDsa65Keypair().publicKey;
  for (const delta of [
    { amount: "1" },
    { payTo: invoice.payer },
    { asset: "USDC" },
    { recentBlockhash: invoice.payer },
    { resource: invoice.resource + "/other" },
    { order: "1".repeat(64) },
    { computeUnitPrice: 0n },
    { payer: invoice.payTo },
    { authorizationKey: foreign },
    { receiptKey: undefined },
    { receiptKey: foreign },
    { network: "native-mainnet" },
    { requireNativeMainnet: true },
  ])
    await assert.rejects(
      verifySoftwareExample(proof, { ...invoice, ...delta }, softwarePin),
    );
});

test("a correctly signed receipt for unrelated bytes is refused", async () => {
  const { proof, invoice, softwarePin } = await runLab({
    onReceipt: (r) => ({ ...r, messageSha256: "1".repeat(64) }),
  });
  await assert.rejects(
    verifySoftwareExample(proof, invoice, softwarePin),
    /signed message/,
  );
});

test("no missing, substituted or altered evidence", async () => {
  const { proof, invoice, softwarePin } = await runLab();
  const other = await runLab();
  for (const delta of [
    { receipt: other.proof.receipt },
    { authorization: other.proof.authorization },
    { evidence: undefined },
    { evidence: other.proof.evidence },
    { signedTransaction: other.proof.signedTransaction },
  ])
    await assert.rejects(
      verifySoftwareExample({ ...proof, ...delta }, invoice, softwarePin),
    );
  proof.signedTransaction[1] ^= 1;
  await assert.rejects(
    verifySoftwareExample(proof, invoice, softwarePin),
    /signature/,
  );
});

test("no silent Bridge fallback, overspend or changes before signing", async () => {
  let calls = 0;
  const reject = (options, reason) =>
    assert.rejects(runLab({ ...options, onWallet: () => calls++ }), reason);
  await reject({ network: "native-mainnet" }, /No Bridge fallback/);
  await reject({ requireNativeMainnet: true }, /No Bridge fallback/);
  await reject(
    {
      beforeCheck: (req) => {
        req.terms.extra.receiptPublicKey = "other";
        return req;
      },
    },
    /facilitator key/,
  );
  await reject(
    {
      beforeCheck: (req) => {
        delete req.terms.extra.submit;
        return req;
      },
    },
    /reviewed client/,
  );
  await reject({ feeLimit: "5999" }, /Fee ceiling/);
  await reject({ perCall: "9999" }, /Per-call/);
  await reject(
    { beforeCheck: (req) => ({ ...req, url: req.url + "/changed" }) },
    /context/,
  );
  await reject(
    {
      beforeCheck: (req) => {
        req.transaction[req.transaction.length - 1] ^= 1;
        return req;
      },
    },
    /transaction/,
  );
  assert.equal(calls, 0);
});

test("snapshot the proof and invoice before asynchronous checks", async () => {
  const { proof, invoice, softwarePin } = await runLab({ split: true });
  const check = verifySoftwareExample(proof, invoice, softwarePin);
  proof.evidence.reviews.length = 0;
  invoice.splits[1].amount = "1";
  assert.equal((await check).verifiedReviews, 2);
});
