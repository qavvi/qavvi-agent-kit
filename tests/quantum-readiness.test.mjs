// Replay Qavvi's public devnet records with the Agent Kit. No RPC, keys or signing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import bs58 from "bs58";
import { Signature, VerifyingKey } from "@blueshift-gg/solana-winternitz";
import { inspectReadiness } from "qavvi-agent-kit/solana/readiness";
import {
  verifyVectorAuthorization,
  inspectVectorAuthorization,
} from "qavvi-agent-kit/solana/vector";
import { pda } from "../src/capsules/wire.js";

const root = new URL(
  "../examples/quantum-readiness/evidence/",
  import.meta.url,
);
const load = (name) =>
  JSON.parse(readFileSync(new URL(name + ".json", root), "utf8"));
const builder = "96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH";
const program = "4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi";
const buffer = "6aKHcxnN4vzNYD4S9BJWTnamPeyrwxHpXxuchGZqhAch";
const falcon = "EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2";
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const system = "11111111111111111111111111111111";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const mint = "1V7iu58VGE5umh3dRE5RyccQLsVjhx8XUQxYYjbbJyS";
const holding = "CtPfB8FpZ7R9yVR8U5KeLtGkmjMcs4S6nR51DXKyV3MG";
const dataAddress = pda([bs58.decode(program)], loader);
const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const b64 = (x) => Buffer.from(x, "base64");
const hash = (...items) =>
  items.reduce((h, b) => h.update(b), createHash("sha256")).digest();
function envelope(name) {
  const record = load(name);
  assert.equal(record.label, name);
  assert.equal(record.genesis, genesis);
  const wire = b64(record.wire);
  const tx = inspectReadiness(wire);
  assert.equal(tx.transactionId, record.signature);
  assert.equal(tx.feePayer, builder);
  assert.equal(tx.version, 1);
  assert.equal(tx.signaturesVerified, true);
  const raw = load("rpc/" + name);
  assert.equal(raw.transaction[0], record.wire);
  assert.equal(String(raw.slot), record.slot);
  assert.equal(raw.meta.err, null);
  return {
    wire,
    ix: tx.instructions.map((i) => ({
      program: i.programId,
      accounts: i.accountIndices.map((a) => tx.accountKeys[a]),
      data: b64(i.dataBase64),
    })),
  };
}

test("reconstruct the complete vault executable from builder-signed loader writes", () => {
  const init = envelope("03-buffer").ix;
  assert.deepEqual(init[1], {
    program: loader,
    accounts: [buffer, builder],
    data: Buffer.alloc(4),
  });
  const chunks = [];
  let offset = 0;
  for (const start of [0, 3072, 6144, 9216]) {
    assert.equal(offset, start);
    for (const { program, accounts, data } of envelope("03-write-" + start)
      .ix) {
      assert.equal(program, loader);
      assert.deepEqual(accounts, [buffer, builder]);
      assert.equal(data.readUInt32LE(), 1);
      assert.equal(data.readUInt32LE(4), offset);
      assert.equal(data.readBigUInt64LE(8), BigInt(data.length - 16));
      chunks.push(data.subarray(16));
      offset += data.length - 16;
    }
  }
  const elf = Buffer.concat(chunks);
  assert.equal(elf.length, 10976);
  assert.equal(
    hash(elf).toString("hex"),
    "14e631050a7d20fee482ddac89ca8d7f10ef2b171b2c831ff3e138a82bd35f55",
  );
  const deploy = envelope("03-deploy").ix;
  assert.equal(deploy.length, 2);
  assert.equal(deploy[1].program, loader);
  assert.deepEqual(deploy[1].accounts, [
    builder,
    dataAddress,
    program,
    buffer,
    "SysvarRent111111111111111111111111111111111",
    "SysvarC1ock11111111111111111111111111111111",
    system,
    builder,
  ]);
  assert.equal(deploy[1].data.readUInt32LE(), 2);
  assert.equal(deploy[1].data.readBigUInt64LE(4), BigInt(elf.length));
  const bank = load("10-snapshot");
  assert.equal(bank.genesis, genesis);
  const state = bank.value[bank.addresses.indexOf(dataAddress)];
  assert.equal(state.owner, loader);
  const bytes = b64(state.data[0]);
  assert.equal(bytes.readUInt32LE(), 3);
  assert.equal(bytes.readBigUInt64LE(4), BigInt(load("03-deploy").slot));
  assert.deepEqual(bytes.subarray(45), elf);
  assert.equal(bytes[12], 1);
  assert.equal(bs58.encode(bytes.subarray(13, 45)), falcon);
});

test("the one-time signature binds the derived vault and recipient", () => {
  const tx = envelope("03-vault");
  assert.equal(tx.ix.length, 2);
  const [open, spend] = tx.ix;
  assert.equal(open.program, program);
  assert.equal(spend.program, program);
  assert.equal(open.data.length, 57);
  assert.equal(spend.data.length, 857);
  assert.deepEqual(
    open.data.subarray(0, 8),
    hash("global:open").subarray(0, 8),
  );
  assert.deepEqual(
    spend.data.subarray(0, 8),
    hash("global:spend").subarray(0, 8),
  );
  const key = open.data.subarray(8, 49);
  const vault = pda([Buffer.from("vault"), hash(key)], program);
  assert.deepEqual(open.accounts, [builder, vault, system]);
  assert.equal(open.data.readBigUInt64LE(49), 750000n);
  assert.deepEqual(spend.accounts, [vault, falcon]);
  const digest = hash(
    "quantum-ready:vault:",
    bs58.decode(vault),
    bs58.decode(falcon),
  );
  VerifyingKey.fromBytes(key).verify(
    digest,
    Signature.fromBytes(spend.data.subarray(8)),
  );
  const checks = load("03-vault-checks");
  assert.equal(checks.vault, vault);
  assert.equal(checks.consensusVerified, false);
});

test("the Falcon signer authorized one test unit and received upgrade authority", () => {
  const create = envelope("10-create").ix;
  assert.equal(create.length, 3);
  assert.deepEqual(create[1], {
    program: token,
    accounts: [mint],
    data: Buffer.from([20, 0, ...bs58.decode(falcon), 0]),
  });
  const previous = inspectVectorAuthorization(envelope("08-proof").wire);
  const prior = load("10-mint-prior");
  assert.equal(prior[0].previousNonce, previous.message);
  const issued = verifyVectorAuthorization(envelope("10-mint").wire, prior);
  assert.equal(issued.members.length, 1);
  assert.equal(issued.members[0].wallet, falcon);
  assert.equal(issued.members[0].scheme, "Falcon-512");
  assert.equal(issued.instructionsBound, true);
  assert.equal(issued.signaturesChecked, true);
  assert.equal(issued.executionVerified, false);
  assert.equal(issued.finalityVerified, false);
  assert.equal(issued.instructions.length, 1);
  const ix = issued.instructions[0];
  assert.equal(ix.programId, token);
  assert.deepEqual(ix.accounts, [mint, holding, falcon]);
  assert.deepEqual(
    b64(ix.dataBase64),
    Buffer.from([14, 1, 0, 0, 0, 0, 0, 0, 0, 0]),
  );
  assert.deepEqual(envelope("10-handover").ix, [
    {
      program: loader,
      accounts: [dataAddress, builder, falcon],
      data: Buffer.from([4, 0, 0, 0]),
    },
  ]);
  // A later authorized devnet trade returned the challenge's test SOL for program rent.
  const returned = verifyVectorAuthorization(envelope("03-reuse").wire, [
    { ...prior[0], previousNonce: issued.message },
  ]);
  assert.equal(returned.instructionsBound, true);
  assert.equal(returned.members[0].wallet, falcon);
});
