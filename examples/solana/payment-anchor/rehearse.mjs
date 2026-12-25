// Only the TDX review and its public verification data use the network.
// No RPC, connected wallet, external input or submission outside LiteSVM.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { createTransferMessage } from "../../../src/capsules/transfer.js";
import { anchorMessage, decodeAnchor } from "./wire.mjs";
import { prepareAnchor, verifyAnchor } from "./proof.mjs";

async function rehearse() {
  const load = createRequire(import.meta.url);
  const { LiteSVM, FailedTransactionMetadata } = load("litesvm");
  const { getTransactionDecoder, getTransactionEncoder } = load("@solana/kit");
  const vm = new LiteSVM().withBlockhashCheck(true).withSigverify(true);
  function decode(wire) {
    const transaction = getTransactionDecoder().decode(wire);
    assert.ok(Buffer.from(getTransactionEncoder().encode(transaction)).equals(wire));
    return transaction;
  }

  const seed = randomBytes(32);
  try {
    const sender = bs58.encode(ed25519.getPublicKey(seed));
    const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
    const amount = 1_000_000n;
    vm.setAccount({
      address: sender,
      lamports: 3_000_000n,
      programAddress: "11111111111111111111111111111111",
      executable: false,
      data: new Uint8Array(),
      space: 0n,
    });
    const initialSender = vm.getBalance(sender);
    const initialRecipient = vm.getBalance(recipient) ?? 0n;
    const message = createTransferMessage({
      sender,
      recipient,
      lamports: String(amount),
      recentBlockhash: vm.latestBlockhash(),
      format: "v0",
    });
    const { anchoredMessage, proof } = await prepareAnchor(message.slice());
    const { message: original, digest } = decodeAnchor(anchoredMessage);
    assert.deepEqual(original, message);

    const sign = (bytes) => Uint8Array.of(1, ...ed25519.sign(bytes, seed), ...bytes);
    const signed = sign(anchoredMessage);
    const wrongDigest = (digest[0] === "0" ? "1" : "0") + digest.slice(1);
    const other = anchorMessage(message, wrongDigest);
    const edited = Uint8Array.of(...signed.subarray(0, 65), ...other);
    const resigned = sign(other);
    seed.fill(0);

    const saved = JSON.parse(JSON.stringify(proof));
    const verified = await verifyAnchor(signed.slice(), saved);
    assert.equal(verified.hardwareVerified, true);
    assert.equal(verified.authorizesSigning, false);
    assert.equal(verified.digest, digest);

    // Editing a signed memo invalidates the wallet signature. Signing the
    // edit again restores VM validity but cannot restore the receipt match.
    assert.ok(vm.simulateTransaction(decode(edited)) instanceof FailedTransactionMetadata);
    await assert.rejects(async () => verifyAnchor(edited, saved));
    assert.ok(!(vm.simulateTransaction(decode(resigned)) instanceof FailedTransactionMetadata));
    await assert.rejects(async () => verifyAnchor(resigned, saved));

    const result = vm.sendTransaction(decode(signed));
    assert.ok(!(result instanceof FailedTransactionMetadata));
    assert.deepEqual(new Uint8Array(result.signature()), signed.slice(1, 65));
    const senderDebit = initialSender - vm.getBalance(sender);
    const recipientCredit = vm.getBalance(recipient) - initialRecipient;
    const fee = senderDebit - recipientCredit;
    assert.equal(recipientCredit, amount);
    assert.equal(fee, 5_000n);
    return {
      scope: "local-payment-anchor-rehearsal",
      execution: "LiteSVM",
      signer: "disposable Ed25519",
      hardwareReview: "Intel TDX / ML-DSA-65",
      receiptDigestMatched: true,
      signedMemoEditRejected: true,
      resignedMemoPassesSimulation: true,
      resignedMemoRejectedByVerifier: true,
      wireBytes: signed.length,
      computeUnits: Number(result.computeUnitsConsumed()),
      senderDebitLamports: Number(senderDebit),
      recipientCreditLamports: Number(recipientCredit),
      feeLamports: Number(fee),
      submittedToNetwork: false,
      mainnetSettlementVerified: false,
    };
  } finally {
    seed.fill(0);
  }
}

if (process.argv.length !== 2) {
  console.error("Usage: node examples/solana/payment-anchor/rehearse.mjs");
  process.exitCode = 2;
} else {
  rehearse()
    .then((result) => console.log(JSON.stringify(result, null, 2)))
    .catch(() => {
      console.error(
        "Anchor rehearsal failed. Check hardware availability and the optional litesvm@1.6.4 and @solana/kit@8.7.0 packages. No funds were sent.",
      );
      process.exitCode = 1;
    });
}
