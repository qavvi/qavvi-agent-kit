import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { assessReadiness } from "../../../src/capsules/readiness.js";
import { verifyWalletCompatibility } from "../../../src/capsules/wallet-lab.js";
import { deriveMlDsa44Address } from "../../../src/capsules/typed-signers.js";
import reference from "./reference.json" with { type: "json" };
import {
  build, cases, channel, client, context, kit, operator, payee, programAddress, receipt, sponsor, web3,
} from "./fixtures.mjs";

const limit = 8192;
const fixtures = Object.entries(cases).map(([name, instructions]) => {
  const sponsored = name.includes("_distinct_");
  return { name, instructions, sponsored, ...build(instructions, sponsored) };
});
function verifyVoucher(bytes, type) {
  const length = type === 3 ? 82 : 50;
  const publicKey = type === 3 ? client.publicKey : operator.publicKey;
  assert.equal(bytes.length, length + 1 + 2420);
  assert.deepEqual([...bytes.slice(0, 2)], [0x56, type]);
  assert.equal(bs58.encode(bytes.slice(2, 34)), channel);
  assert.equal(bytes.readBigUInt64LE(34), 80n);
  assert.equal(bytes.readBigInt64LE(42), type === 3 ? 10120n : 0n);
  if (type === 3) assert.equal(bs58.encode(bytes.slice(50, 82)), operator.address);
  assert.equal(bytes[length], 1);
  assert.ok(ml_dsa44.verify(bytes.slice(length + 1), bytes.slice(0, length), publicKey, { context }),
    "invalid voucher signature");
}

function verifyInstructions(message, instructions) {
  assert.equal(message.version, 2);
  assert.equal(message.configMask, 12);
  assert.equal(message.numInstructions, instructions.length);
  message.instructionPayloads.forEach((payload, i) => {
    const keys = payload.instructionAccountIndices.map(j => message.staticAccounts[j]);
    const header = message.instructionHeaders[i];
    assert.equal(message.staticAccounts[header.programAccountIndex], programAddress);
    assert.deepEqual(keys, instructions[i].accounts.map(a => a.address));
    const data = Buffer.from(payload.instructionData);
    if (data[0] === 17) {
      assert.equal(keys[3], receipt);
      verifyVoucher(data.subarray(1), 3);
    } else if (data[0] === 18) {
      assert.equal(data.length, 1);
      assert.deepEqual(keys, [channel, receipt, payee.address]);
    } else {
      assert.ok(data[0] === 14 ? data[1] <= 1 : data[0] === 4 && [2, 3].includes(data[1]));
      const inline = data[1] % 2 === 1;
      if (inline) verifyVoucher(data.subarray(2, 2505), 3);
      else assert.equal(keys.at(-2), receipt);
      verifyVoucher(data.subarray(inline ? 2505 : 2), 4);
    }
  });
}

for (const { name, instructions, sponsored, wire, signers } of fixtures) {
  test(name, async t => {
    t.diagnostic(`${wire.byteLength} signed bytes, ${signers.length} transaction signer(s)`);
    const tx = kit.getTransactionDecoder().decode(wire);
    const message = kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes);
    assert.deepEqual(kit.getTransactionEncoder().encode(tx), wire);
    assert.deepEqual(message.staticAccounts.slice(0, message.header.numSignerAccounts),
      signers.map(s => s.address));
    // A cleanup refund promotes the payee to writable, even when a sponsor pays fees.
    assert.equal(message.header.numReadonlySignerAccounts,
      Number(sponsored && instructions.length === 1 && instructions[0].data[0] === 4));
    for (const { address } of signers) {
      const entry = tx.signatures[address];
      assert.equal(entry[0], 1);
      const key = entry.slice(2, 1314);
      assert.equal(deriveMlDsa44Address(key, entry[1]).address, address);
      assert.ok(ml_dsa44.verify(entry.slice(1314), tx.messageBytes, key, { context: bs58.decode(address) }));
    }
    verifyInstructions(message, instructions);
    assert.equal(createHash("sha256").update(wire).digest("hex"), reference.fixtureSha256[name]);
    const policy = { expectedFeePayer: signers[0].address, requireMlDsa44: true };
    if (wire.length > limit) {
      assert.throws(() => assessReadiness(wire, policy), /signed Solana transaction bytes/);
      await assert.rejects(verifyWalletCompatibility(wire, { kit, web3 }, policy), /8192/);
    } else {
      const report = await verifyWalletCompatibility(wire, { kit, web3 }, policy);
      assert.equal(report.wireBytes, wire.length);
      assert.equal(report.exactBytesMatched, true);
      assert.equal(report.signaturesVerified, true);
      assert.equal(report.executionChecked, false);
      const remaining = limit - wire.length;
      assert.ok(assessReadiness(wire, { ...policy, minFreeBytes: remaining }).passesPolicy);
      assert.deepEqual(assessReadiness(wire, { ...policy, minFreeBytes: remaining + 1 }).issues,
        ["insufficient-room"]);
    }
  });
}

test("compare the signed matrix to the pinned script and check extra signer costs", () => {
  const sizes = Object.fromEntries(fixtures.map(({ name, wire }) => [name, wire.byteLength]));
  assert.equal(fixtures.length, 14);
  assert.equal(fixtures.filter(({ wire }) => wire.length <= limit).length, 6);
  assert.equal(Object.keys(reference.upstreamBytes).length, 12);
  for (const [name, expected] of Object.entries(reference.upstreamBytes)) {
    assert.equal(sizes[name], expected, name);
  }
  assert.equal(sizes.seal_cached_close - sizes.cached_close, 1);
  assert.equal(sizes.seal_cached_close_distinct_payee - sizes.seal_cached_close, 32 + 3734);
  assert.ok(sizes.seal_inline_distinct_payee > 12288);
});

test("a signed transaction can still carry an invalid operator claim", () => {
  const [cached] = cases.cached;
  const data = Buffer.from(cached.data);
  data[data.length - 1] ^= 1;
  const { wire } = build([{ ...cached, data }], false);
  const tx = kit.getTransactionDecoder().decode(wire);
  assert.equal(assessReadiness(wire).passesPolicy, true);
  assert.throws(() => verifyInstructions(kit.getCompiledTransactionMessageDecoder().decode(tx.messageBytes),
    [cached]), /invalid voucher signature/);
  assert.throws(() => assessReadiness(wire, { expectedFeePayer: sponsor.address }), /expected fee payer/);
  wire[wire.length - 1] ^= 1;
  assert.throws(() => assessReadiness(wire), /signature/i);
});
