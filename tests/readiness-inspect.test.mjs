import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";
import { assessReadiness } from "../src/capsules/readiness.js";
import {
  deriveMlDsa44Address,
  inspectTypedTransaction,
} from "../src/capsules/typed-signers.js";

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
});

const read = (name) =>
  JSON.parse(
    readFileSync(
      new URL(
        "../examples/solana/edgenet-ml-dsa-" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
const transfer = read("transfer");
const swap = read("swap");
const wire = (record) => Buffer.from(record.transaction[0], "base64");
const system = Buffer.alloc(32);
const lifetime = Buffer.alloc(32, 80);
const seed = Buffer.alloc(32, 9);
const payer = ed25519.getPublicKey(seed);
const recipient = Buffer.alloc(32, 4);
const table = Buffer.alloc(32, 21);

// Sign the entire test message, including deliberately unsupported layouts,
// so parsing checks are exercised independently of corrupt signatures.
function signed(message, seeds = [seed]) {
  return Buffer.concat([
    Buffer.of(seeds.length),
    ...seeds.map((key) => ed25519.sign(message, key)),
    message,
  ]);
}

function v0({
  keys = [payer, recipient, system],
  header = [1, 0, 1],
  instruction = Buffer.of(2, 2, 0, 1, 0),
  lookups = Buffer.of(0),
} = {}) {
  return Buffer.concat([
    Buffer.of(0x80, ...header, keys.length),
    ...keys,
    lifetime,
    Buffer.of(1),
    instruction,
    lookups,
  ]);
}

function corrupt(bytes, offset) {
  const copy = Buffer.from(bytes);
  copy[offset] ^= 1;
  return copy;
}

test("archived legacy and v2 transfers retain their distinct signed identities", () => {
  const legacy = inspectReadiness(wire(transfer.migration));
  const typed = inspectReadiness(wire(transfer.record));
  assert.equal(legacy.format, "legacy");
  assert.equal(legacy.version, "legacy");
  assert.equal(legacy.transactionId, transfer.migrationId);
  assert.equal(legacy.feePayer, transfer.source);
  assert.equal(legacy.feePayerScheme, "Ed25519");
  assert.equal(legacy.wireBytes, 215);
  assert.equal(legacy.messageBytes, 150);
  assert.equal(legacy.config, null);
  assert.equal(legacy.ed25519, 1);
  assert.equal(legacy.mlDsa44, 0);
  assert.equal(typed.format, "v2");
  assert.equal(typed.version, 2);
  assert.equal(typed.transactionId, transfer.transactionId);
  assert.equal(typed.feePayer, transfer.sender);
  assert.equal(typed.feePayerScheme, "ML-DSA-44");
  assert.equal(typed.mlDsa44, 1);
  assert.equal(typed.ed25519, 0);
  assert.equal(typed.wireBytes, 3898);
  assert.equal(typed.messageBytes, 164);
  assert.equal(typed.config.computeUnitLimit, 20000);
  assert.equal(typed.config.priorityFeeLamports, "0");
  for (const tx of [legacy, typed]) {
    assert.deepEqual(JSON.parse(JSON.stringify(tx)), tx);
    assert.equal(tx.signaturesVerified, true);
    assert.deepEqual(tx.writableAccountIndices, [0, 1]);
    assert.equal(tx.accountKeys[0], tx.feePayer);
    assert.equal(tx.instructionCount, 1);
    assert.equal(tx.instructions[0].programId, bs58.encode(system));
    assert.deepEqual(tx.instructions[0].accountIndices, [0, 1]);
    assert.equal(tx.projection.messageBytes, 164);
    assert.equal(tx.projection.wireBytes, 3898);
    assert.equal(tx.projection.remainingBytes, 4294);
    assert.equal(tx.projection.fitsSizeLimit, true);
  }
});

test("two-signer setup and swap verify both signatures and expose separate payloads", () => {
  const setup = inspectReadiness(wire(swap.setup));
  const tx = inspectReadiness(wire(swap.record));
  assert.equal(setup.transactionId, swap.setupId);
  assert.equal(setup.ed25519, 2);
  assert.equal(setup.instructionCount, 8);
  assert.equal(tx.transactionId, swap.transactionId);
  assert.equal(tx.mlDsa44, 2);
  assert.equal(tx.projection.wireBytes, 7778);
  assert.deepEqual(tx.writableAccountIndices, [0, 1, 2, 3]);
  assert.deepEqual(
    tx.instructions.map((ix) => [
      ix.programIndex,
      ix.accountIndices,
      ix.dataBase64,
    ]),
    [
      [5, [0, 1], "AgAAAEBCDwAAAAAA"],
      [6, [2, 4, 3, 1], "DEBCDwAAAAAABg=="],
    ],
  );
  for (const offset of [1, 65]) {
    assert.throws(
      () => inspectReadiness(corrupt(wire(swap.setup), offset)),
      /signature/,
    );
  }
  for (const offset of [tx.messageBytes + 1314, tx.wireBytes - 1]) {
    assert.throws(() => inspectReadiness(corrupt(wire(swap.record), offset)));
  }
});

test("signed v0 with multibyte compact data length projects the actual v2 layout", () => {
  const payload = Buffer.alloc(130, 42);
  const message = v0({
    instruction: Buffer.concat([Buffer.of(2, 2, 0, 1, 0x82, 1), payload]),
  });
  const bytes = signed(message);
  const tx = inspectReadiness(bytes.subarray());
  assert.equal(tx.format, "v0");
  assert.equal(tx.version, 0);
  assert.equal(tx.transactionId, bs58.encode(bytes.subarray(1, 65)));
  assert.equal(tx.messageBytes, message.length);
  assert.equal(tx.lifetime, bs58.encode(lifetime));
  assert.equal(tx.instructions[0].dataBase64, payload.toString("base64"));
  assert.equal(tx.lookupCount, 0);
  assert.equal(tx.projection.messageBytes, 42 + 3 * 32 + 8 + 4 + 2 + 130);
  assert.equal(tx.projection.wireBytes, 4016);
  assert.ok(tx.projection.assumptions.length > 0);
  assert.equal(tx.projectionUnavailableReason, null);
  assert.throws(() => inspectReadiness(corrupt(bytes, 1)));
  assert.throws(() => inspectReadiness(corrupt(bytes, bytes.length - 2)));
});

test("v0 lookup indices remain unresolved and never produce a migration estimate", () => {
  const lookups = Buffer.concat([Buffer.of(1), table, Buffer.of(1, 7, 1, 3)]);
  const instruction = Buffer.of(2, 3, 0, 3, 4, 0);
  const bytes = signed(v0({ instruction, lookups }));
  const tx = inspectReadiness(bytes);
  assert.equal(tx.lookupCount, 1);
  assert.equal(tx.unresolvedAccountCount, 2);
  assert.equal(tx.accountKeys.length, 3);
  assert.deepEqual(tx.instructions[0].accountIndices, [0, 3, 4]);
  assert.deepEqual(tx.lookups, [
    {
      accountKey: bs58.encode(table),
      writableIndices: [7],
      readonlyIndices: [3],
    },
  ]);
  assert.equal(tx.projection, null);
  assert.match(tx.projectionUnavailableReason, /lookup/);
  const staged = assessReadiness(bytes, { signerPlan: ["ML-DSA-44"] });
  assert.equal(staged.signerPlan.projection, null);
  assert.deepEqual(staged.issues, ["projection-unavailable"]);
  for (const invalid of [
    Buffer.of(3, 1, 0, 0), // Program cannot come from a table.
    Buffer.of(2, 1, 5, 0), // Outside static and loaded keys.
  ])
    assert.throws(() =>
      inspectReadiness(signed(v0({ instruction: invalid, lookups }))),
    );
  for (const tail of [
    Buffer.of(0, 0), // Empty table descriptor.
    Buffer.of(1, 7, 1, 7), // Same key twice.
    Buffer.of(1, 7, 1), // Missing final index.
    Buffer.concat([
      Buffer.of(254, 1),
      Buffer.from(Array.from({ length: 254 }, (_, i) => i)),
      Buffer.of(0),
    ]),
  ]) {
    const bad = Buffer.concat([Buffer.of(1), table, tail]);
    assert.throws(() => inspectReadiness(signed(v0({ lookups: bad }))));
  }
});

test("read-only cosigners count toward the projected size and all signatures are mandatory", () => {
  const seeds = [seed, Buffer.alloc(32, 12), Buffer.alloc(32, 13)];
  const message = v0({
    header: [3, 2, 1],
    keys: [...seeds.map((key) => ed25519.getPublicKey(key)), recipient, system],
    instruction: Buffer.of(4, 2, 0, 3, 0),
  });
  const bytes = signed(message, seeds);
  const tx = inspectReadiness(bytes);
  assert.deepEqual(tx.writableAccountIndices, [0, 3]);
  assert.deepEqual(
    tx.signers.map((s) => s.writable),
    [true, false, false],
  );
  assert.equal(tx.ed25519, 3);
  assert.equal(tx.projection.signerBytes, 3 * 3734);
  assert.ok(tx.projection.remainingBytes < 0);
  assert.equal(tx.projection.fitsSizeLimit, false);
  const staged = assessReadiness(bytes, {
    signerPlan: ["ML-DSA-44", "ML-DSA-44", "Ed25519"],
  });
  assert.equal(staged.signerPlan.projection.fitsSizeLimit, true);
  assert.deepEqual(staged.issues, ["over-limit"]);
  assert.equal(staged.passesPolicy, false);
  assert.throws(() => inspectReadiness(signed(message, seeds.slice(0, 2))));
  assert.throws(() => inspectReadiness(corrupt(signed(message, seeds), 129)));
});

test("rejects malformed, noncanonical, unsigned or trailing legacy and v0 data", () => {
  const good = signed(v0());
  for (const invalid of [
    null,
    [],
    new Uint8Array(),
    new Uint8Array(8193),
    Buffer.concat([good, Buffer.alloc(1233 - good.length)]),
    Buffer.concat([Buffer.of(0x81, 0), good.subarray(1)]),
    Buffer.concat([Buffer.of(1), Buffer.alloc(64), v0()]),
    signed(Buffer.concat([v0(), Buffer.of(0)])),
    signed(v0().subarray(0, -1)),
    signed(v0({ header: [1, 1, 1] })),
    signed(v0({ header: [1, 0, 3] })),
    signed(v0({ keys: [payer, payer, system] })),
    signed(v0({ instruction: Buffer.of(0, 0, 0) })),
    signed(v0({ instruction: Buffer.of(2, 1, 3, 0) })),
    signed(v0({ instruction: Buffer.of(2, 0x80, 0, 0) })),
    signed(v0({ instruction: Buffer.of(2, 0, 0x80, 0x80, 1) })),
    signed(v0({ lookups: Buffer.of(0x80, 0) })),
    signed(Buffer.concat([Buffer.of(0x81), v0().subarray(1)])),
    Buffer.concat([wire(transfer.migration), Buffer.of(0)]),
    wire(transfer.migration).subarray(0, -1),
  ])
    assert.throws(() => inspectReadiness(invalid));
});

function mixed(bump) {
  const { publicKey, secretKey } = ml_dsa44.keygen(Buffer.alloc(32, 23));
  const signer = deriveMlDsa44Address(publicKey, bump);
  const address = bs58.decode(signer.address);
  const config = Buffer.alloc(20);
  config.writeBigUInt64LE(9007199254740993n);
  config.writeUInt32LE(32768, 16);
  const message = Buffer.concat([
    Buffer.of(130, 2, 1, 1, 31, 0, 0, 0),
    lifetime,
    Buffer.of(1, 3),
    payer,
    address,
    system,
    config,
    Buffer.of(2, 2, 1, 0, 0, 1, 42),
  ]);
  return Buffer.concat([
    message,
    Buffer.of(0),
    ed25519.sign(message, seed),
    Buffer.of(1, signer.bump),
    publicKey,
    ml_dsa44.sign(message, secretKey, {
      context: address,
      extraEntropy: false,
    }),
  ]);
}

test("mixed v2 with a full configuration retains exact priority fee and signer order", () => {
  const bytes = mixed();
  const tx = inspectReadiness(bytes);
  assert.equal(tx.config.priorityFeeLamports, "9007199254740993");
  assert.equal(tx.feePayerScheme, "Ed25519");
  assert.equal(tx.ed25519, 1);
  assert.equal(tx.mlDsa44, 1);
  assert.deepEqual(
    tx.signers.map((s) => s.scheme),
    ["Ed25519", "ML-DSA-44"],
  );
  assert.deepEqual(tx.writableAccountIndices, [0]);
  assert.equal(tx.instructions[0].dataBase64, "Kg==");
  assert.equal(tx.projection.wireBytes, tx.messageBytes + 7468);
  for (const invalid of [
    bytes.subarray(0, -1),
    Buffer.concat([bytes, Buffer.of(0)]),
    corrupt(bytes, tx.messageBytes + 1),
    corrupt(bytes, bytes.length - 1),
  ])
    assert.throws(() => inspectReadiness(invalid));
});

test("the readiness profile explicitly rejects valid alternate typed bumps", () => {
  const bytes = mixed(253);
  assert.equal(inspectTypedTransaction(bytes).signers[1].canonical, false);
  assert.throws(() => inspectReadiness(bytes), /canonical ML-DSA-44/);
});

test("oversized v2 instruction layouts are never reported as fitting", () => {
  const instruction = Buffer.concat([
    Buffer.of(2, 128, 2),
    Buffer.alloc(256),
    Buffer.of(0),
  ]);
  const tx = inspectReadiness(signed(v0({ instruction })));
  assert.equal(tx.instructions[0].accountIndices.length, 256);
  assert.equal(tx.projection, null);
  assert.match(tx.projectionUnavailableReason, /limits/);
});
