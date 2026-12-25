// Offline interoperability only. The RPC balances and position are archived
// observations. The live verifier separately checks finality reports and TDX.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import {
  getBase64Encoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getPublicKeyFromAddress,
  getSignatureFromTransaction,
  getTransactionDecoder,
  getTransactionEncoder,
  verifySignature,
} from "@solana/kit";
import audit from "../../../examples/solana/public-payment/audit.json" with { type: "json" };
import record from "../../../examples/solana/public-payment/transaction.json" with { type: "json" };
import { checkPublicTransfer } from "../../../src/capsules/public-transfer.js";

const signature =
  "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF";
const genesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const hashJson = (fields) =>
  createHash("sha256").update(JSON.stringify(fields)).digest("hex");

test("Solana Kit and Capsules agree on the archived mainnet payment and audit commitment", async () => {
  assert.equal(record.transaction[1], "base64");
  const wire = getBase64Encoder().encode(record.transaction[0]);
  const tx = getTransactionDecoder().decode(wire);
  const message = getCompiledTransactionMessageDecoder().decode(
    tx.messageBytes,
  );
  assert.deepEqual(
    getCompiledTransactionMessageEncoder().encode(message),
    tx.messageBytes,
  );
  assert.deepEqual(getTransactionEncoder().encode(tx), wire);
  assert.equal(getSignatureFromTransaction(tx), signature);
  assert.equal(audit.signature, signature);
  assert.equal(record.version, 0);
  assert.equal(message.version, 0);
  assert.deepEqual(message.header, {
    numSignerAccounts: 1,
    numReadonlySignerAccounts: 0,
    numReadonlyNonSignerAccounts: 1,
  });
  assert.equal(message.staticAccounts.length, 3);
  assert.equal(message.addressTableLookups?.length ?? 0, 0);
  const [sender, recipient, program] = message.staticAccounts;
  assert.equal(program, "11111111111111111111111111111111");
  assert.notEqual(sender, recipient);
  assert.deepEqual(Object.keys(tx.signatures), [sender]);
  const key = await getPublicKeyFromAddress(sender);
  assert.equal(
    await verifySignature(key, tx.signatures[sender], tx.messageBytes),
    true,
  );

  assert.equal(message.instructions.length, 1);
  const [ix] = message.instructions;
  assert.equal(ix.programAddressIndex, 2);
  assert.deepEqual(ix.accountIndices, [0, 1]);
  const data = Buffer.from(ix.data);
  assert.equal(data.length, 12);
  assert.equal(data.readUInt32LE(0), 2); // SystemInstruction::Transfer
  const amount = data.readBigUInt64LE(4);
  assert.equal(amount, 47_729_801n);
  const { meta, slot, transactionIndex } = record;
  assert.equal(meta.err, null);
  assert.equal(meta.fee, 5_000);
  assert.deepEqual(meta.innerInstructions, []);
  const [before, destination, system] = meta.preBalances.map(BigInt);
  assert.deepEqual(meta.postBalances.map(BigInt), [
    before - amount - BigInt(meta.fee),
    destination + amount,
    system,
  ]);
  assert.equal(slot, 485_853_042);
  assert.equal(transactionIndex, 7);
  assert.equal(audit.slot, slot);
  assert.equal(audit.transactionIndex, transactionIndex);

  // Reconstruct the public binding using Kit's message and Node's SHA-256.
  // The signed transaction's recent blockhash differs from its inclusion block.
  assert.equal(audit.version, "qavvi-public-payment-audit-v1");
  const challenge = hashJson([
    audit.version,
    genesis,
    signature,
    slot,
    audit.blockhash,
    transactionIndex,
  ]);
  const commitment = hashJson([
    "qavvi-solana-capsule-v2",
    "qavvi/solana-tdx-wallet-v1",
    audit.publicSalt,
    challenge,
    [
      ["genesisHash", genesis],
      ["maxLamports", String(amount)],
      ["recipient", recipient],
      ["sender", sender],
    ],
    Buffer.from(tx.messageBytes).toString("base64"),
  ]);
  assert.equal(audit.capsule.binding.commitment, commitment);
  assert.deepEqual(checkPublicTransfer(signature, record), {
    signature,
    slot,
    transactionIndex,
    sender,
    recipient,
    lamports: String(amount),
    feeLamports: meta.fee,
    message: tx.messageBytes,
  });
});

test("both verifiers reject a one-lamport edit even with matching balance changes", async () => {
  const wire = getBase64Encoder().encode(record.transaction[0]);
  const tx = getTransactionDecoder().decode(wire);
  const message = getCompiledTransactionMessageDecoder().decode(
    tx.messageBytes,
  );
  const [sender] = message.staticAccounts;
  const [instruction] = message.instructions;
  const data = Buffer.from(instruction.data);
  data.writeBigUInt64LE(data.readBigUInt64LE(4) + 1n, 4);
  const messageBytes = getCompiledTransactionMessageEncoder().encode({
    ...message,
    instructions: [{ ...instruction, data }],
  });
  const key = await getPublicKeyFromAddress(sender);
  assert.equal(
    await verifySignature(key, tx.signatures[sender], messageBytes),
    false,
  );
  const changed = structuredClone(record);
  changed.transaction[0] = Buffer.from(
    getTransactionEncoder().encode({ ...tx, messageBytes }),
  ).toString("base64");
  changed.meta.postBalances[0]--;
  changed.meta.postBalances[1]++;
  assert.throws(
    () => checkPublicTransfer(signature, changed),
    /payer signature/,
  );
});
