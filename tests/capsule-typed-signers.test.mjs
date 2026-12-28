import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  sign as nativeSign,
} from "node:crypto";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  SIMD_0759,
  SIMD_0759_PREVIEW,
  deriveMlDsa44Address,
  inspectTypedTransaction,
} from "../src/capsules/typed-signers.js";

// Public test vector. The canonical and alternate addresses were independently
// computed with @solana/web3.js PublicKey.findProgramAddressSync and
// createProgramAddressSync for the zero System Program ID.
const xi = createHash("sha256")
  .update("solana-ml-dsa-44-key-derive-v1")
  .update(Buffer.from(Array.from({ length: 32 }, (_, i) => i)))
  .digest();
const first = ml_dsa44.keygen(xi);
const second = ml_dsa44.keygen(Buffer.alloc(32, 83));
const edSeed = Buffer.alloc(32, 34);
const zero = Buffer.alloc(32);
const canonical = "ANs5WiVVQwFjf89gEkMyDbSHCfKm2UznpRjMCkhfaRGz";

function lattice(keys = first, bump, context) {
  const pda = deriveMlDsa44Address(keys.publicKey, bump);
  return {
    key: bs58.decode(pda.address),
    sign: (bytes) =>
      Buffer.concat([
        Buffer.from([1, pda.bump]),
        keys.publicKey,
        ml_dsa44.sign(bytes, keys.secretKey, {
          extraEntropy: false,
          context: context ?? bs58.decode(pda.address),
        }),
      ]),
  };
}
const conventional = {
  key: ed25519.getPublicKey(edSeed),
  sign: (bytes) => Buffer.concat([Buffer.of(0), ed25519.sign(bytes, edSeed)]),
};

// Separate fixture writer with two instruction headers, a full config mask
// and a fee larger than Number.MAX_SAFE_INTEGER. No network or live lifetime.
function build(rows = [lattice()], padding = 0) {
  const n = rows.length;
  const header = Buffer.alloc(42);
  header.set([130, n, n - 1, 1]);
  header.writeUInt32LE(31, 4);
  header.set([2, n + 2], 40);
  const config = Buffer.alloc(20);
  config.writeBigUInt64LE(9007199254740993n);
  config.writeUInt32LE(112000, 8);
  config.writeUInt32LE(65536, 12);
  config.writeUInt32LE(32768, 16);
  const data = Buffer.alloc(12);
  data.writeUInt32LE(2);
  data.writeBigUInt64LE(78n, 4);
  const heads = Buffer.from([n + 1, 2, 12, 0, n + 1, 1, 0, 0]);
  heads.writeUInt16LE(padding, 6);
  const message = Buffer.concat([
    header,
    ...rows.map((r) => r.key),
    Buffer.alloc(32, 91),
    zero,
    config,
    heads,
    Buffer.of(0, n),
    data,
    Buffer.of(0),
    Buffer.alloc(padding, 44),
  ]);
  return Buffer.concat([message, ...rows.map((r) => r.sign(message))]);
}
const wire = build();
const offset = wire.length - 3734;
const changed = (index, value) => {
  const copy = Buffer.from(wire);
  copy[index] = value ?? copy[index] ^ 1;
  return copy;
};

test("typed signer address matches independently derived System Program PDAs and rejects on-curve bumps", () => {
  assert.equal(
    createHash("sha256").update(first.publicKey).digest("hex"),
    "7b23206e4dcccb0e31ebf5983ea3690ef755e204341c8e726e7f8ec177869ca7",
  );
  assert.deepEqual(deriveMlDsa44Address(first.publicKey), {
    address: canonical,
    bump: 253,
    canonical: true,
  });
  assert.deepEqual(deriveMlDsa44Address(first.publicKey, 252), {
    address: "6KkxW1JyN34T9u4ZrGdKzy9WcGy3RbMRJtpPTjAobjrh",
    bump: 252,
    canonical: false,
  });
  for (const bad of [-1, 254, 255, 256, 2.4, "252", null])
    assert.throws(() => deriveMlDsa44Address(first.publicKey, bad));
  for (const invalid of [zero, new Uint8Array(1952), first.secretKey])
    assert.throws(() => deriveMlDsa44Address(invalid));
});

test("pinned offline inspection verifies exact v2 framing, pure ML-DSA-44 and config without assigning a transaction ID", () => {
  const result = inspectTypedTransaction(wire);
  assert.equal(SIMD_0759_PREVIEW, SIMD_0759);
  assert.equal(result.revision, "74c50984158b8fd7271cd4af95e274aa9b0e96e7");
  assert.equal(result.feePayer.address, canonical);
  assert.equal(result.signers[0], result.feePayer);
  assert.equal(result.signers[0].canonical, true);
  assert.equal(result.allMlDsa44, true);
  assert.equal(result.signaturesVerified, true);
  assert.equal(result.previewOnly, true);
  assert.equal(result.broadcastSupported, false);
  assert.equal(result.messageBytes, offset);
  assert.equal(result.transactionBytes, wire.length);
  assert.equal("transactionId" in result, false);
  assert.equal(
    result.messageSha256,
    createHash("sha256").update(wire.subarray(0, offset)).digest("hex"),
  );
  assert.equal(result.config.priorityFeeLamports, "9007199254740993");
  assert.equal(result.config.computeUnitLimit, 112000);
  assert.equal(result.config.loadedAccountsDataSizeLimit, 65536);
  assert.equal(result.config.heapBytes, 32768);
  assert.equal(result.programs.length, 2);
  assert.ok(
    Object.isFrozen(result) &&
      Object.isFrozen(result.signers) &&
      Object.isFrozen(result.feePayer),
  );
  const noncanonical = inspectTypedTransaction(build([lattice(first, 252)]));
  assert.equal(noncanonical.feePayer.canonical, false);
});

test("ML-DSA-44 requires each signer's raw address as its own context", () => {
  for (const context of [
    Buffer.alloc(0), // superseded empty-context draft
    Buffer.from(canonical), // base58 text
    bs58.decode(deriveMlDsa44Address(first.publicKey, 252).address),
  ])
    assert.throws(
      () => inspectTypedTransaction(build([lattice(first, 253, context)])),
      /Invalid ML-DSA-44/,
    );
  const wrongSecond = lattice(second, undefined, bs58.decode(canonical));
  assert.throws(
    () => inspectTypedTransaction(build([lattice(), wrongSecond])),
    /Invalid ML-DSA-44/,
  );
});

test("mixed and Ed25519-only signatures are checked separately and never labeled all ML-DSA-44", () => {
  for (const rows of [
    [conventional],
    [lattice(), conventional],
    [conventional, lattice()],
  ]) {
    const bytes = build(rows);
    const result = inspectTypedTransaction(bytes);
    assert.equal(result.allMlDsa44, false);
    assert.equal(result.signers.length, rows.length);
    assert.equal(
      result.feePayer.scheme,
      rows[0] === conventional ? "Ed25519" : "ML-DSA-44",
    );
    assert.equal(result.signers[0].writable, true);
    if (rows.length > 1) assert.equal(result.signers[1].writable, false);
    bytes[bytes.length - 1] ^= 1;
    assert.throws(() => inspectTypedTransaction(bytes));
  }
});

test("rejects malformed counts, addresses, config, instruction boundaries, wrong schemes and tampering", () => {
  const config = 42 + 3 * 32;
  const instructions = config + 20;
  for (const [i, value] of [
    [0, 129],
    [1, 0],
    [1, 13],
    [2, 1],
    [3, 3],
    [4, 1],
    [4, 2],
    [4, 32],
    [40, 65],
    [41, 65],
    [config + 16, 1],
    [instructions, 0],
    [instructions, 3],
    [instructions + 3, 255],
    [instructions + 8, 3],
    [offset, 2],
    [offset, 129],
    [offset + 1, 255],
    [offset + 1, 252],
    [8],
    [42],
    [offset - 1],
    [offset + 2],
    [offset + 1314],
    [wire.length - 1],
  ])
    assert.throws(() => inspectTypedTransaction(changed(i, value)));
  const duplicate = Buffer.from(wire);
  duplicate.copy(duplicate, 74, 42, 74);
  assert.throws(() => inspectTypedTransaction(duplicate), /Duplicate/);
  for (const size of [
    0,
    1,
    41,
    42,
    config,
    instructions,
    offset,
    offset + 1,
    offset + 2,
    wire.length - 1,
  ])
    assert.throws(() => inspectTypedTransaction(wire.subarray(0, size)));
  assert.throws(
    () => inspectTypedTransaction(Buffer.concat([wire, Buffer.of(0)])),
    /Trailing/,
  );
});

test("accepts two ML-DSA-44 signatures at 8192 bytes and rejects a larger wire payload", () => {
  const rows = [lattice(), lattice(second)];
  const room = SIMD_0759_PREVIEW.maxBytes - build(rows).length;
  const result = inspectTypedTransaction(build(rows, room));
  assert.equal(result.transactionBytes, 8192);
  assert.equal(result.signers.length, 2);
  assert.throws(() => inspectTypedTransaction(build(rows, room + 1)), /8192/);
});

test("CLI inspects stdin, rejects a changed signature and never prints transaction bytes or addresses", () => {
  const cli = fileURLToPath(
    new URL("../examples/solana/typed-signers.mjs", import.meta.url),
  );
  const run = (args, input) =>
    spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", input });
  const demo = run([]);
  assert.equal(demo.status, 0, demo.stderr);
  assert.equal(JSON.parse(demo.stdout).changedAmountRejected, true);
  const valid = run(["--stdin"], wire);
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(JSON.parse(valid.stdout).broadcastSupported, false);
  assert.ok(!valid.stdout.includes(canonical));
  for (const invalid of [changed(8), Buffer.alloc(8193)]) {
    const failed = run(["--stdin"], invalid);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
  }
});

// Node 24.7 and newer expose FIPS 204 natively. Cross-check the inspector
// against independent OpenSSL signatures when the runtime supports them.
const [major, minor] = process.versions.node.split(".").map(Number);
if (major > 24 || (major === 24 && minor >= 7)) {
  test("accepts an independently generated OpenSSL ML-DSA-44 signature", () => {
    const { publicKey, privateKey } = generateKeyPairSync("ml-dsa-44");
    const raw = publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-1312);
    const { address, bump } = deriveMlDsa44Address(raw);
    const tx = build([
      {
        key: bs58.decode(address),
        sign: (msg) =>
          Buffer.concat([
            Buffer.of(1, bump),
            raw,
            nativeSign(null, msg, {
              key: privateKey,
              context: bs58.decode(address),
            }),
          ]),
      },
    ]);
    assert.equal(inspectTypedTransaction(tx).feePayer.address, address);
  });
}

// These are read-only observations. They never change a signing or settlement pin.
const pairDigest = "f179d4e8668895511a6b2b59bfbac91d269b0178f39bbb79995654a6be017dbf";
const pairWire = readFileSync(new URL("../examples/solana/edgenet-two-signers.bin", import.meta.url));
const original = "wnK3YuJPu95kQmNkCsSNZVphQBANPDxqXVrwBQndFWk";
const december = "AE5oKD8UMTERYvmqBFaUepp6YFXUHzaeZfsxm4swKqFC";
const samples = new Map([
  [original, [
    { slot: 544769, digest: "1998efef2a2d1740e6d1f839e0880aeab07751a16ef06dcd5dbca859fc8830d0",
      count: 1, debit: 5000 },
  ]],
  [december, [
    { slot: 2113495, digest: "adb1978faae71cbc9af75495b11102ba3db469639e7d8b2bb6d01cdb0b0f67a9",
      count: 1, debit: 5000 },
    { slot: 2113421, digest: pairDigest, count: 2, debit: 2237200 },
  ]],
]);

function checkSignedBytes(bytes, sample) {
  assert.equal(createHash("sha256").update(bytes).digest("hex"), sample.digest);
  const info = inspectTypedTransaction(bytes);
  assert.equal(info.feePayer.scheme, "ML-DSA-44");
  assert.equal(info.allMlDsa44, true);
  assert.equal(info.signaturesVerified, true);
  assert.equal(info.signers.length, sample.count);
  assert.equal(new Set(info.signers.map((s) => s.address)).size, sample.count);
  return info;
}

test("archived Edgenet v2 transaction needs both ML-DSA-44 signatures", () => {
  const info = checkSignedBytes(pairWire, samples.get(december)[1]);
  assert.equal(info.messageBytes, 391);
  assert.equal(info.transactionBytes, 7859);
  assert.equal(info.broadcastSupported, false);
  assert.throws(() => checkSignedBytes(pairWire, samples.get(original)[0]));
  const stride = (pairWire.length - info.messageBytes) / 2;
  // Change one byte in each signature separately, without the file digest check.
  for (const offset of [pairWire.length - 1 - stride, pairWire.length - 1]) {
    const changed = Buffer.from(pairWire);
    changed[offset] ^= 1;
    assert.throws(() => inspectTypedTransaction(changed));
  }
});

test(
  "verify ML-DSA-44 fee payers only at the pinned slots for the observed Edgenet genesis",
  { skip: process.env.QAVVI_TEST_EDGENET_SIGNER !== "1" },
  async () => {
    async function read(method, params) {
      const response = await fetch("https://edgenet.solana.com/", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.id, 1);
      assert.equal(body.error, undefined);
      return body.result;
    }
    const genesis = await read("getGenesisHash", []);
    const pinned = samples.get(genesis);
    assert.ok(pinned, "No reviewed signer records for this Edgenet genesis.");
    for (const sample of pinned) {
      const block = await read("getBlock", [sample.slot, {
        maxSupportedTransactionVersion: 2,
        commitment: "finalized",
        encoding: "base64",
        rewards: false,
      }]);
      assert.equal(block.transactions.length, 1);
      const [{ version, transaction, meta }] = block.transactions;
      assert.equal(version, 2);
      assert.equal(transaction[1], "base64");
      const bytes = Buffer.from(transaction[0], "base64");
      assert.equal(bytes.toString("base64"), transaction[0]);
      checkSignedBytes(bytes, sample);
      if (sample.digest === pairDigest) assert.deepEqual(bytes, pairWire);
      assert.equal(meta.err, null);
      assert.equal(meta.fee, sample.count * 5000);
      assert.equal(meta.preBalances[0] - meta.postBalances[0], sample.debit);
    }
    assert.equal(await read("getGenesisHash", []), genesis);
  },
);
