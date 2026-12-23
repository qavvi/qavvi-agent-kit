import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  getPublicKeyFromAddress,
  getTransactionDecoder,
  verifySignature,
  type Instruction,
} from "@solana/kit";
import {
  VECTOR_PROGRAM_ID,
  deriveVector,
  getAdvanceInstruction,
  getPassthroughInstruction,
  landedTransactionFromRpc,
  lamportDelta,
  parseVectorTransaction,
  passthroughSigner,
  verifyMessageFalcon512,
  type InnerInstruction,
  type RpcTransactionBase64,
} from "@quantum-ready/vector-kit";
import { builderAddress } from "./devnet";
import { payment, target } from "./vector-wallet";

const publicKey = Uint8Array.from(
  readFileSync(new URL("../evidence/falcon-public.bin", import.meta.url)),
);
const recipient = target(builderAddress);
const amount = 1_000_000n;

// Match the intended call and the observed CPI, including all accounts and bytes.
function matches(
  actual: Pick<InnerInstruction, "programId" | "accounts" | "data">,
  expected: Instruction,
) {
  return (
    actual.programId === expected.programAddress &&
    actual.accounts.length === expected.accounts?.length &&
    expected.accounts.every((a, i) => a.address === actual.accounts[i]) &&
    Buffer.from(actual.data).equals(Uint8Array.from(expected.data!))
  );
}

/**
 * Verify Qavvi's two signatures and compare its signed transfer to the RPC result.
 * The RPC supplies execution, account balances, CU and slot. The caller must check
 * devnet genesis and commitment. Vector checks the pre-spend nonce on chain.
 */
export async function verifyReceipt(
  raw: RpcTransactionBase64,
  expectedSignature: string,
  expectedWire?: string,
): Promise<{ units: number; slot: string; fee: string }> {
  const [wire, encoding] = raw.transaction;
  const meta = raw.meta;
  assert(
    meta?.err === null && Number(raw.version) === 1,
    "Expected successful v1",
  );
  assert(
    wire && encoding === "base64" && raw.transaction.length === 2,
    "Expected base64",
  );
  assert(expectedWire === undefined || expectedWire === wire, "Wire mismatch");
  const bytes = Buffer.from(wire, "base64");
  assert(
    bytes.length <= 4096 && bytes.toString("base64") === wire,
    "Invalid wire",
  );
  const tx = landedTransactionFromRpc(raw);
  assert(
    tx.version === 1 &&
      tx.feePayer === builderAddress &&
      tx.signatures.length === 1 &&
      tx.signature === expectedSignature,
    "Unexpected transaction or fee payer",
  );
  const signed = getTransactionDecoder().decode(bytes);
  assert(
    await verifySignature(
      await getPublicKeyFromAddress(builderAddress),
      signed.signatures[builderAddress]!,
      signed.messageBytes,
    ),
    "Invalid builder signature",
  );

  const ref = await deriveVector("falcon512", publicKey);
  const { advances, verifies, passthroughs } = parseVectorTransaction(tx, [
    VECTOR_PROGRAM_ID,
  ]);
  const [verify] = verifies,
    [advance] = advances,
    [pass] = passthroughs;
  const [verifyIx, advanceIx, passIx] = tx.instructions;
  assert(
    tx.instructions.length === 3 &&
      verifies.length === 1 &&
      advances.length === 1 &&
      passthroughs.length === 1 &&
      verify?.instructionIndex === 0 &&
      advance?.instructionIndex === 1 &&
      pass?.instructionIndex === 2 &&
      verifyIx &&
      advanceIx &&
      passIx &&
      verify.vector === ref.vector &&
      verify.verifier === ref.verifier &&
      verifyIx.accounts.length === 2 &&
      verify.flag === 0 &&
      verify.signatureLength === 666 &&
      tx.slot > 0n &&
      tx.slot <= advance.validUntil &&
      matches(
        advanceIx,
        getAdvanceInstruction(VECTOR_PROGRAM_ID, [ref], advance.validUntil),
      ),
    "Unexpected Falcon or Vector instructions",
  );
  assert(
    verifyMessageFalcon512(
      publicKey,
      verify.messageBytes,
      verifyIx.data.slice(1),
    ),
    "Invalid Falcon signature",
  );
  const send = payment(builderAddress, ref);
  const expected = getPassthroughInstruction(
    VECTOR_PROGRAM_ID,
    [passthroughSigner(ref)],
    [send],
  );
  assert(
    matches(passIx, expected) &&
      meta.innerInstructions?.length === 1 &&
      pass.inner.length === 1 &&
      pass.inner[0]?.stackHeight === 2 &&
      matches(pass.inner[0], send),
    "Expected a single matching System transfer",
  );

  const n = tx.accountKeys.length;
  assert(
    meta.preBalances.length === n &&
      meta.postBalances.length === n &&
      new Set(tx.accountKeys.map((k) => k.address)).size === n &&
      !meta.loadedAddresses?.readonly.length &&
      !meta.loadedAddresses?.writable.length &&
      !tx.config?.priorityFeeLamports &&
      tx.fee === 5000n &&
      lamportDelta(tx, builderAddress) === -tx.fee &&
      lamportDelta(tx, recipient) === amount &&
      lamportDelta(tx, ref.system) === -amount,
    "Unexpected payment or fee balance changes",
  );
  for (const { address } of tx.accountKeys) {
    const { pre, post } = tx.balances[address]!;
    assert(pre >= 0n && post >= 0n, "Negative balance");
    if (
      address !== builderAddress &&
      address !== recipient &&
      address !== ref.system
    )
      assert(pre === post, "Unexpected balance movement");
  }
  const units = tx.unitsConsumed;
  assert(
    units !== null &&
      Number.isSafeInteger(units) &&
      units > 0 &&
      units <= (tx.config?.computeUnitLimit ?? 0),
    "Invalid compute units",
  );
  if (tx.logs.length) {
    const costs = tx.logs.flatMap((line) => {
      const entry = /^Program (\w+) consumed (\d+) of \d+ compute units$/.exec(
        line,
      );
      return entry && (entry[1] === ref.verifier || entry[1] === ref.programId)
        ? [Number(entry[2])]
        : [];
    });
    assert(
      costs.length === 3 && costs.reduce((sum, v) => sum + v, 0) === units,
      "Compute usage disagrees with execution logs",
    );
  }
  return { units, slot: String(tx.slot), fee: String(tx.fee) };
}
