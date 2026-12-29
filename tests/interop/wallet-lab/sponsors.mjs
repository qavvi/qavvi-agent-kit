import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { inspectReadiness } from "@qavvi/capsules/readiness";
import * as kit from "@solana/kit";
import * as web3 from "@solana/web3.js";
import { assessReadiness } from "../../../src/capsules/readiness.js";
import { verifyWalletCompatibility } from "../../../src/capsules/wallet-lab.js";

const { TransactionV2, Keypair, MlDsa44Keypair, SystemProgram } = web3;
const decoder = kit.getTransactionDecoder();
const encoder = kit.getTransactionEncoder();
const addr = (k) => k.signerAddress ?? k.publicKey;
const scheme = (k) => (k.signerAddress ? "ML-DSA-44" : "Ed25519");
const hash = (wire) => createHash("sha256").update(wire).digest("hex");

function checkPolicy(wire, config, payerPq, senderPq) {
  const report = assessReadiness(wire, {
    ...config,
    requireMlDsa44Sender: true,
    requireMlDsa44Payer: true,
  });
  assert.equal(report.solSenderScheme, senderPq ? "ML-DSA-44" : "Ed25519");
  assert.equal(report.passesPolicy, payerPq && senderPq);
  assert.equal(report.issues.includes("sender-not-ml"), !senderPq);
  assert.equal(report.issues.includes("payer-not-ml"), !payerPq);

  const { expectedSolTransfer: order, expectedFeePayer: payer } = config;
  const rejections = {};
  // The sponsor is a valid signer but fills neither role in this transfer.
  for (const [label, change] of Object.entries({
    rejectedWrongAmount: { lamports: "2" },
    rejectedReversedOrder: { sender: order.recipient, recipient: order.sender },
    rejectedWrongRecipient: { recipient: payer },
    rejectedWrongSender: { sender: payer },
  })) {
    assert.throws(
      () =>
        assessReadiness(wire, {
          ...config,
          expectedSolTransfer: { ...order, ...change },
        }),
      {
        name: "Error",
        message: "Signed transaction does not match the expected SOL transfer.",
      },
      label,
    );
    rejections[label] = true;
  }
  assert.throws(
    () => assessReadiness(wire, { ...config, expectedFeePayer: order.sender }),
    {
      name: "Error",
      message: "Signed transaction does not match the expected fee payer.",
    },
  );
  return {
    rolePolicyIssues: report.issues,
    ...rejections,
    rejectedWrongFeePayer: true,
  };
}

const results = [];
for (const payerPq of [false, true])
  for (const senderPq of [false, true])
    for (const payerFirst of [true, false]) {
      const payer = await (payerPq ? MlDsa44Keypair : Keypair).generate();
      const sender = await (senderPq ? MlDsa44Keypair : Keypair).generate();
      const recipient = (await Keypair.generate()).publicKey;
      const tx = new TransactionV2({
        feePayer: addr(payer),
        recentBlockhash: "11111111111111111111111111111111",
      });
      tx.add(
        SystemProgram.transfer({
          fromPubkey: addr(sender),
          toPubkey: recipient,
          lamports: 1,
        }),
      );
      const id = tx.id;
      const [one, two] = payerFirst ? [payer, sender] : [sender, payer];
      await tx.partialSign(one);
      const partial = tx.serialize({ requireAllSignatures: false });
      const decoded = decoder.decode(partial.slice());
      assert.equal(decoded.signatures[addr(two).toBase58()], null);
      const preserved = decoded.signatures[addr(one).toBase58()].slice();
      const prior = hash(partial);
      const restored = await TransactionV2.from(encoder.encode(decoded));
      assert.equal(restored.id, id);
      await restored.partialSign(two);
      const wire = restored.serialize();
      assert.equal(await restored.verifySignatures(true), true);
      const full = decoder.decode(wire.slice());
      assert.deepEqual(full.signatures[addr(one).toBase58()], preserved);
      assert.equal(hash(partial), prior);
      assert.deepEqual(encoder.encode(full), wire);
      const c = inspectReadiness(wire);
      assert.equal(c.signaturesVerified, true);
      assert.equal(c.transactionId, id);
      assert.deepEqual(
        c.signers.map((s) => s.scheme),
        [scheme(payer), scheme(sender)],
      );
      assert.deepEqual(
        c.signers.map((s) => s.address),
        [addr(payer).toBase58(), addr(sender).toBase58()],
      );
      const config = {
        expectedFeePayer: addr(payer).toBase58(),
        expectedSolTransfer: {
          sender: addr(sender).toBase58(),
          recipient: recipient.toBase58(),
          lamports: "1",
        },
        expectedTransactionId: id,
      };
      await verifyWalletCompatibility(wire, { kit, web3 }, config);
      results.push({
        payer: scheme(payer),
        sender: scheme(sender),
        first: payerFirst ? "payer" : "sender",
        partial: partial.length,
        full: wire.length,
        firstSignaturePreserved: true,
        idMatched: true,
        verified: true,
        ...checkPolicy(wire, config, payerPq, senderPq),
      });
    }
assert.equal(results.length, 8);
console.log(
  JSON.stringify(
    { node: process.version, orderPolicyEnabled: true, results },
    null,
    2,
  ),
);
