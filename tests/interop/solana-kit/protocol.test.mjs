// Run with the root dependencies and this folder's pinned experimental Kit.
// Decoding does not assert runtime support for any particular transaction size.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getAddressEncoder,
  getCompiledTransactionMessageDecoder,
  getCompiledTransactionMessageEncoder,
  getProgramDerivedAddress,
  getTransactionDecoder,
  getTransactionEncoder,
  getTypedSignerAddress,
  ML_DSA_44_SIGNATURE_SCHEME,
} from "@solana/kit";
import { rehearseLaunchGuard } from "../../../cli/launch-guard.mjs";
import {
  registrationFixtures,
  unregistrationFixtures,
} from "../../../cli/vote-registration.mjs";

async function roundtrip(wire) {
  const tx = getTransactionDecoder().decode(wire);
  const message = getCompiledTransactionMessageDecoder().decode(
    tx.messageBytes,
  );
  const encoded = getCompiledTransactionMessageEncoder().encode(message);
  assert.deepEqual(encoded, tx.messageBytes);
  assert.deepEqual(
    getTransactionEncoder().encode({ ...tx, messageBytes: encoded }),
    wire,
  );
  assert.deepEqual(
    Object.keys(tx.signatures),
    message.staticAccounts.slice(0, message.header.numSignerAccounts),
  );
  for (const [account, sig] of Object.entries(tx.signatures)) {
    if (sig.length === 3734) {
      assert.equal(sig[0], ML_DSA_44_SIGNATURE_SCHEME);
      const [address, bump] = await getTypedSignerAddress({
        scheme: sig[0],
        publicKey: sig.slice(2, 1314),
      });
      assert.equal(address, account);
      assert.equal(bump, sig[1]);
    }
  }
  return { tx, message };
}

test("Solana Kit round-trips two guarded sales with two typed signers each", async () => {
  for (const extended of [false, true]) {
    const { typed, typedTerms } = rehearseLaunchGuard(extended);
    const { tx, message } = await roundtrip(typed);
    assert.equal(message.version, 2);
    assert.equal(message.numInstructions, 3);
    assert.deepEqual(Object.keys(tx.signatures), [
      typedTerms.buyer,
      typedTerms.seller,
    ]);
    assert.deepEqual(
      Object.values(tx.signatures).map((s) => s.length),
      [3734, 3734],
    );
    assert.deepEqual(
      message.instructionPayloads.map((p) => p.instructionData[0]),
      [7, 2, 12],
    );
    assert.deepEqual(
      message.instructionHeaders.map((h) => h.numInstructionAccounts),
      [7, 2, 4],
    );
  }
});

test("Solana Kit preserves all six signed SIMD-0772 registration cases", async () => {
  const fixtures = registrationFixtures();
  assert.equal(fixtures.length, 6);
  for (const { wire, expected } of fixtures) {
    const { message } = await roundtrip(wire);
    const keys = message.staticAccounts;
    assert.equal(keys[0], expected.payer);
    assert.equal(message.numInstructions, 1);
    const payload = message.instructionPayloads[0];
    assert.equal(payload.instructionData.length, 3736);
    assert.deepEqual(
      payload.instructionData.slice(4, 1316),
      expected.publicKey,
    );
    assert.equal(
      keys[payload.instructionAccountIndices[0]],
      expected.voteAccount,
    );
    assert.equal(
      keys[payload.instructionAccountIndices[2]],
      expected.withdrawer,
    );
    assert.equal(keys[payload.instructionAccountIndices[3]], expected.payer);
  }
});

test("Solana Kit derives the unregister PDA and preserves refund roles and bytes", async () => {
  const fixtures = unregistrationFixtures();
  assert.equal(fixtures.length, 6);
  const programAddress = "Vote111111111111111111111111111111111111111";
  for (const { wire, expected } of fixtures) {
    const { voteAccount, payer, withdrawer, recipient } = expected;
    const [registration] = await getProgramDerivedAddress({
      programAddress,
      seeds: [
        getAddressEncoder().encode(voteAccount),
        "pq_finalization_vote_pubkey",
      ],
    });
    const { tx, message } = await roundtrip(wire);
    const keys = message.staticAccounts;
    assert.equal(message.numInstructions, 1);
    const [header] = message.instructionHeaders;
    const [payload] = message.instructionPayloads;
    assert.equal(keys[header.programAccountIndex], programAddress);
    assert.deepEqual(payload.instructionData, Uint8Array.of(22, 0, 0, 0));
    assert.deepEqual(
      payload.instructionAccountIndices.map((i) => keys[i]),
      [voteAccount, registration, withdrawer, recipient],
    );
    assert.deepEqual(Object.keys(tx.signatures), [
      ...new Set([payer, withdrawer]),
    ]);
    const {
      numSignerAccounts,
      numReadonlySignerAccounts,
      numReadonlyNonSignerAccounts,
    } = message.header;
    const writable = keys.filter((_, i) =>
      i < numSignerAccounts
        ? i < numSignerAccounts - numReadonlySignerAccounts
        : i < keys.length - numReadonlyNonSignerAccounts,
    );
    assert.deepEqual(
      new Set(writable),
      new Set([payer, registration, recipient]),
    );
  }
});
