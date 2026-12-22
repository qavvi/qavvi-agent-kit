// Replay Qavvi's public devnet records with the Agent Kit. No RPC, keys or signing.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import bs58 from "bs58";
import { falcon512padded } from "@noble/post-quantum/falcon.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { slh_dsa_sha2_128s } from "@noble/post-quantum/slh-dsa.js";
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

const gateProgram = "4tayqUxa1kfeSfdvAdiDDQmte6bGveQfK31aVUcFzfx7";
const heavyProgram = "BLcqUrTdMnS9kwX4hp64YzpKnWSKJomfQHsPsnBZFNEV";
const slhProgram = "3d5BcY6LaZMAsFvntnmpzhzHFpy24z8R7n7e6phd1Cob";
const disc = (name) => hash("global:" + name).subarray(0, 8);
const le64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(n);
  return b;
};

for (const [label, address, length] of [
  ["04-deploy", gateProgram, 112672],
  ["05-deploy", heavyProgram, 277864],
  ["09-deploy", slhProgram, 22560],
]) {
  test(
    label +
      " allocates the expected program and names the Qavvi devnet builder",
    () => {
      const { ix } = envelope(label);
      assert.equal(ix.length, 2);
      const [create, deploy] = ix;
      assert.equal(create.program, system);
      assert.deepEqual(create.accounts, [builder, address]);
      assert.equal(create.data.readUInt32LE(), 0);
      assert.equal(create.data.readBigUInt64LE(12), 36n);
      assert.equal(bs58.encode(create.data.subarray(20)), loader);
      assert.equal(deploy.program, loader);
      assert.equal(deploy.data.readUInt32LE(), 2);
      assert.equal(deploy.data.readBigUInt64LE(4), BigInt(length));
      assert.deepEqual(deploy.accounts.slice(0, 3), [
        builder,
        pda([bs58.decode(address)], loader),
        address,
      ]);
      assert.equal(deploy.accounts.at(-1), builder);
    },
  );
}

test("two Falcon approvals bind separate recipients, amounts and sequential nonces", () => {
  const { ix } = envelope("04-gate");
  assert.equal(ix.length, 4);
  const [registration, funding, ...payments] = ix;
  assert.equal(registration.program, gateProgram);
  assert.deepEqual(registration.data.subarray(0, 8), disc("register"));
  const pk = registration.data.subarray(8);
  assert.equal(pk.length, 897);
  const gate = pda([Buffer.from("gate"), hash(pk)], gateProgram);
  assert.deepEqual(registration.accounts, [builder, gate, system]);
  assert.deepEqual(funding, {
    program: system,
    accounts: [builder, gate],
    data: Buffer.concat([Buffer.from([2, 0, 0, 0]), le64(2000000n)]),
  });
  for (const [i, transfer] of payments.entries()) {
    const recipient = [falcon, builder][i];
    assert.equal(transfer.program, gateProgram);
    assert.deepEqual(transfer.accounts, [gate, recipient]);
    assert.deepEqual(transfer.data.subarray(0, 8), disc("transfer"));
    const bytes = transfer.data.subarray(8, 16);
    assert.equal(bytes.readBigUInt64LE(), 1000000n);
    const sig = transfer.data.subarray(16);
    assert.equal(sig.length, 666);
    const intent = (to, amount, nonce) =>
      hash(
        "quantum-ready:gate:",
        bs58.decode(gate),
        bs58.decode(to),
        amount,
        le64(nonce),
      );
    const n = BigInt(i);
    assert(falcon512padded.verify(sig, intent(recipient, bytes, n), pk));
    assert(!falcon512padded.verify(sig, intent(recipient, bytes, n + 1n), pk));
    assert(!falcon512padded.verify(sig, intent(recipient, le64(1n), n), pk));
    assert(!falcon512padded.verify(sig, intent(gate, bytes, n), pk));
  }
});

function preparedKey(label) {
  const { ix } = envelope(label);
  assert.equal(ix.length, 3);
  const pk = ix[0].data.subarray(8);
  assert.equal(pk.length, 1312);
  const address = pda([Buffer.from("mldsa"), hash(pk)], heavyProgram);
  for (const [i, step] of ix.entries()) {
    assert.equal(step.program, heavyProgram);
    assert.deepEqual(step.accounts, [builder, address, system]);
    assert.deepEqual(
      step.data,
      i === 0 ? Buffer.concat([disc("init"), pk]) : disc("extend"),
    );
  }
  return { pk, address };
}

test("the judge key and the separate public ML-DSA-44 replay key are distinct", () => {
  const judge = preparedKey("05-prepare");
  assert.equal(
    hash(judge.pk).toString("hex"),
    "9d38b4fff32e32f2148cb664e82833f3dc92c4f8ee39f766fbf8997b1578ea8e",
  );
  const { pk, address } = preparedKey("05-replay-setup");
  assert.notEqual(address, judge.address);
  const { ix } = envelope("05-verify");
  assert.equal(ix.length, 1);
  const v = ix[0];
  assert.equal(v.program, heavyProgram);
  assert.deepEqual(v.accounts, [address]);
  assert.deepEqual(v.data.subarray(0, 8), disc("verify"));
  const msg = v.data.subarray(8, 40),
    sig = v.data.subarray(40);
  assert.equal(sig.length, 2420);
  assert(ml_dsa44.verify(sig, msg, pk));
  assert(!ml_dsa44.verify(sig, msg, judge.pk));
  assert(!ml_dsa44.verify(sig, hash(msg), pk));
});

test("assemble three signed writes and verify the full SLH-DSA signature", () => {
  const slot = 535999053n;
  const dst = pda([Buffer.from("sig"), bs58.decode(builder)], slhProgram);
  let offset = 0;
  let last = slot;
  assert(BigInt(load("09-deploy").slot) < slot);
  const chunks = [];
  for (const start of [0, 2619, 5238]) {
    assert.equal(offset, start);
    const name = "09-upload-" + start;
    const { ix } = envelope(name);
    assert.equal(ix.length, 1);
    const write = ix[0];
    assert(BigInt(load(name).slot) > last);
    last = BigInt(load(name).slot);
    assert.equal(write.program, slhProgram);
    assert.deepEqual(write.accounts, [builder, dst, system]);
    assert.deepEqual(write.data.subarray(0, 8), disc("write"));
    assert.equal(write.data.readUInt32LE(8), start);
    chunks.push(write.data.subarray(12));
    offset += write.data.length - 12;
  }
  const sig = Buffer.concat(chunks);
  assert.equal(sig.length, 7856);
  const { ix } = envelope("09-verify");
  assert(BigInt(load("09-verify").slot) > last);
  assert.equal(ix.length, 1);
  assert.equal(ix[0].program, slhProgram);
  assert.deepEqual(ix[0].accounts, [dst]);
  const data = ix[0].data;
  assert.deepEqual(data.subarray(0, 8), disc("verify"));
  const pk = data.subarray(8, 40),
    msg = data.subarray(40);
  assert.equal(
    pk.toString("hex"),
    "6285ba8c91cf2c3d215de15c0a3919b340a7734dcf789f189b79fc78769f1c6d",
  );
  assert.equal(
    msg.toString("hex"),
    "eb4991d604cd32728591574e2197baeb3093ba4c7b221f2295b300b05e5915c7",
  );
  assert(slh_dsa_sha2_128s.verify(sig, msg, pk));
  assert(!slh_dsa_sha2_128s.verify(sig, hash(msg), pk));
  for (const pos of [
    0,
    16,
    32,
    ...Array.from({ length: 7 }, (_, i) => 2928 + i * 704),
  ]) {
    const changed = Buffer.from(sig);
    changed[pos] ^= 1;
    assert(!slh_dsa_sha2_128s.verify(changed, msg, pk));
  }
});
