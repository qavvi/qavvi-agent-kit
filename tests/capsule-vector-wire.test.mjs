import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import { test } from "node:test";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  attachDevnetFeeSignature,
  createDevnetVectorRegistration,
  deriveDevnetVector,
  vectorPlan,
} from "../src/capsules/vector-v1.js";

// Offline fixture only. The test key is public and the blockhash is synthetic.
// PDAs were computed separately with @solana/web3.js findProgramAddressSync.
// Vector seeds are "vector", byte 5, SHA-256(publicKey). Canonical bump 255.
const vector = "74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv";
const instructions = "Sysvar1nstructions1111111111111111111111111";
const cpmm = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const sender = "H9E9YTNkG2SE5ayfvY3co6XBXsnoA6M2DE14fxo7PAr1";
const keys = [
  sender,
  "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi", // pool
  "DgPhN9ZJnrJEPiGJu7MAWMbLWLzxsjZxn5kEzNUDrw8C", // WSOL ATA
  "D6Xss8Yskw7ZTgoQyRJGCk3Mi8huoRt1vQ4TERTzGWPY", // USDC ATA
  "27BrJmur5Yyr3sdy3tahMEgmxHHfL37rZrbgG6UVDLWj",
  "8DqEa86tbnLEg77DbkK59aEwobuGG9oDg7A3gZbq8yYd",
  "CvAn1Ux7rgyNt5WJSZ7GSHm8h8LpJ9kZBxZ6qh1m3tM",
  cpmm,
  "CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq",
  "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy",
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "So11111111111111111111111111111111111111112",
  "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
];
const swapIndices = [0, 8, 9, 1, 2, 3, 4, 5, 10, 10, 11, 12, 6];
const recentBlockhash = bs58.encode(Buffer.alloc(32, 91));
const { publicKey, secretKey } = ml_dsa44.keygen(Buffer.alloc(32, 29));
const nonce = Buffer.alloc(32, 5);
const validUntil = 533750431;
const hash = (...chunks) => {
  const h = createHash("sha256");
  for (const chunk of chunks) h.update(chunk);
  return h.digest();
};
const addressOf = (key) =>
  bs58.encode(key.export({ format: "der", type: "spki" }).subarray(-32));
const payer = generateKeyPairSync("ed25519");
const feePayer = addressOf(payer.publicKey);
const feeSign = (message) => sign(null, message, payer.privateKey);
const authorize = (payload, key = secretKey) =>
  ml_dsa44.sign(payload, key, { extraEntropy: false });
const registration = (patch = {}) =>
  createDevnetVectorRegistration({
    publicKey,
    feePayer,
    recentBlockhash,
    ...patch,
  });

// Standalone inner message writer. Does not use the SDK's swap or wire helpers.
const swapData = Buffer.alloc(24);
hash("global:swap_base_input").copy(swapData, 0, 0, 8);
swapData.writeBigUInt64LE(100000n, 8);
swapData.writeBigUInt64LE(450n, 16);
function swap({
  format = "legacy",
  blockhash = recentBlockhash,
  accounts = keys,
  data = swapData,
} = {}) {
  return Buffer.concat([
    Buffer.from(format === "v0" ? [128] : []),
    Buffer.of(1, 0, 6, accounts.length),
    ...accounts.map((k) => bs58.decode(k)),
    bs58.decode(blockhash),
    Buffer.of(1, 7, swapIndices.length, ...swapIndices, data.length),
    data,
    Buffer.from(format === "v0" ? [0] : []),
  ]);
}
const plan = (patch = {}) =>
  vectorPlan({
    publicKey,
    feePayer,
    nonce,
    validUntil,
    message: swap(),
    ...patch,
  });

// Parse the v1 outer message using its wire counts, independent of pack().
function unpack(message) {
  const raw = Buffer.from(message);
  assert.deepEqual(raw.subarray(0, 3), Buffer.of(129, 1, 0));
  assert.equal(raw.readUInt32LE(4), 12);
  const count = raw[40],
    addressCount = raw[41];
  const accountKeys = Array.from({ length: addressCount }, (_, i) =>
    bs58.encode(raw.subarray(42 + 32 * i, 74 + 32 * i)),
  );
  assert.equal(new Set(accountKeys).size, addressCount);
  const config = 42 + 32 * addressCount;
  assert.equal(raw.readUInt32LE(config + 4), 64 * 1024 * 1024);
  const headers = config + 8;
  let pos = headers + 4 * count;
  const ix = Array.from({ length: count }, (_, i) => {
    const start = headers + i * 4;
    assert.equal(accountKeys[raw[start]], vector);
    const n = raw[start + 1],
      size = raw.readUInt16LE(start + 2);
    const indices = Array.from(raw.subarray(pos, pos + n));
    assert.ok(indices.every((k) => k < addressCount));
    pos += n;
    const data = raw.subarray(pos, pos + size);
    pos += size;
    return { indices, data };
  });
  assert.equal(pos, raw.length);
  return {
    accountKeys,
    ix,
    readOnly: raw[3],
    blockhash: bs58.encode(raw.subarray(8, 40)),
    compute: raw.readUInt32LE(config),
  };
}

// Construct the runtime's full instructions sysvar from the signed wire.
// Include duplicate account positions, global privileges and both absolute
// offsets. Remove only the signature bytes when hashing the final buffer.
function independentDigest(decoded) {
  const { ix, accountKeys, readOnly } = decoded;
  const sysvar = Buffer.alloc(4096);
  sysvar.writeUInt16LE(ix.length);
  let pos = 2 + 2 * ix.length,
    signatureStart;
  ix.forEach(({ indices, data }, i) => {
    sysvar.writeUInt16LE(pos, 2 + 2 * i);
    pos = sysvar.writeUInt16LE(indices.length, pos);
    for (const k of indices) {
      sysvar[pos++] =
        Number(k === 0) | (k < accountKeys.length - readOnly ? 2 : 0);
      sysvar.set(bs58.decode(accountKeys[k]), pos);
      pos += 32;
    }
    sysvar.set(bs58.decode(vector), pos);
    pos += 32;
    pos = sysvar.writeUInt16LE(data.length, pos);
    if (i === 0) signatureStart = pos + 9;
    pos += data.copy(sysvar, pos);
  });
  pos = sysvar.writeUInt16LE(0, pos); // advance is the active instruction
  assert.equal(sysvar.readUInt16LE(4), signatureStart + 2420);
  const commitment = hash(
    sysvar.subarray(0, signatureStart),
    sysvar.subarray(signatureStart + 2420, pos),
  );
  return hash(commitment, nonce, bs58.decode(sender));
}

test("Vector registration binds a known ML-DSA-44 PDA and packs all three allocation steps", () => {
  assert.equal(
    hash(publicKey).toString("hex"),
    "59c2744a10a7e5803d52c9387a1502b9cee4b4c45b4d38bad8916360e9f310cd",
  );
  assert.equal(deriveDevnetVector(publicKey), sender);
  const { authority, message } = registration();
  assert.equal(authority, sender);
  const out = unpack(message);
  assert.equal(out.blockhash, recentBlockhash);
  assert.equal(out.compute, 1400000);
  assert.equal(out.readOnly, 2);
  assert.deepEqual(out.accountKeys, [
    feePayer,
    sender,
    "11111111111111111111111111111111",
    vector,
  ]);
  assert.equal(out.ix.length, 3);
  for (const ix of out.ix) assert.deepEqual(ix.indices, [0, 1, 2]);
  assert.deepEqual(
    out.ix.map((ix) => ix.data),
    [Buffer.concat([Buffer.of(2, 5), publicKey]), Buffer.of(2), Buffer.of(2)],
  );
  for (const bad of [
    null,
    Buffer.alloc(1311),
    Buffer.alloc(1313),
    Buffer.alloc(1952),
  ])
    assert.throws(() => registration({ publicKey: bad }));
  for (const bad of ["", sender, "0".repeat(32)])
    assert.throws(() => registration({ feePayer: bad }));
  assert.throws(() => registration({ recentBlockhash: "abc" }));
});

test("Vector signs a reconstructed runtime sysvar and exact Raydium amounts", () => {
  const p = plan();
  const sig = authorize(p.payload);
  const raw = p.build(sig);
  const out = unpack(raw);
  assert.equal(raw.length, 3048);
  assert.equal(out.compute, 600000);
  assert.equal(out.blockhash, recentBlockhash);
  assert.equal(out.readOnly, 8);
  assert.deepEqual(out.accountKeys, [
    feePayer,
    ...keys.slice(0, 7),
    instructions,
    ...keys.slice(7),
    vector,
  ]);
  assert.equal(out.ix.length, 2);
  const [advance, pass] = out.ix;
  assert.deepEqual(advance.indices, [1, 8]);
  assert.equal(advance.data[0], 0);
  assert.equal(advance.data.readBigUInt64LE(1), BigInt(validUntil));
  assert.deepEqual(advance.data.subarray(9), Buffer.from(sig));
  assert.deepEqual(
    pass.indices.map((k) => out.accountKeys[k]),
    [instructions, sender, cpmm, ...swapIndices.map((i) => keys[i])],
  );
  assert.deepEqual(
    pass.data,
    Buffer.concat([Buffer.of(1, 1, 0, 1, 13, 24, 0), swapData]),
  );
  const digest = independentDigest(out);
  assert.equal(
    digest.toString("hex"),
    "bc7b54fee60858ea0755cedad5d850dee8a2cf3c0cf5123525075201e6f1be19",
  );
  assert.deepEqual(Buffer.from(p.nextNonce), digest);
  assert.deepEqual(
    Buffer.from(p.payload),
    Buffer.concat([Buffer.from("vector:"), digest]),
  );
  assert.deepEqual(plan({ message: swap({ format: "v0" }) }).build(sig), raw);
});

test("Vector rejects an old authorization after nonce advancement, expiry edits, changed amounts or destination", () => {
  const p = plan();
  const sig = authorize(p.payload);
  const changed = Buffer.from(sig);
  changed[0] ^= 1;
  for (const bad of [
    changed,
    sig.subarray(1),
    Buffer.alloc(2421),
    authorize(p.nextNonce),
  ])
    assert.throws(() => p.build(bad));
  const accounts = keys.slice();
  accounts[3] = bs58.encode(Buffer.alloc(32, 13));
  const edits = [
    { nonce: p.nextNonce },
    { validUntil: validUntil + 1 },
    { message: swap({ accounts }) },
  ];
  for (const offset of [8, 16]) {
    const data = Buffer.from(swapData);
    data[offset] ^= 1;
    edits.push({ message: swap({ data }) });
  }
  for (const patch of edits) {
    const edited = plan(patch);
    assert.notDeepEqual(edited.payload, p.payload);
    assert.throws(() => edited.build(sig), /ML-DSA-44/);
  }
  const large = plan({ validUntil: 2 ** 32 + 91 });
  assert.equal(
    unpack(large.build(authorize(large.payload))).ix[0].data.readBigUInt64LE(1),
    4294967387n,
  );
});

test("Vector rejects invalid nonce, expiry, owner, program, message lengths and extra instructions", () => {
  for (const bad of [
    0,
    -1,
    2.5,
    "42",
    NaN,
    Infinity,
    Number.MAX_SAFE_INTEGER + 1,
  ])
    assert.throws(() => plan({ validUntil: bad }));
  for (const bad of [null, Buffer.alloc(31), Buffer.alloc(33)])
    assert.throws(() => plan({ nonce: bad }));
  for (const i of [0, 7]) {
    const accounts = keys.slice();
    accounts[i] = bs58.encode(Buffer.alloc(32, 8));
    assert.throws(() => plan({ message: swap({ accounts }) }));
  }
  const extra = swap();
  extra[4 + 32 * keys.length + 32] = 2;
  for (const message of [
    extra,
    swap().subarray(1),
    swap({ data: swapData.subarray(1) }),
    Buffer.concat([swap(), Buffer.of(0)]),
  ])
    assert.throws(() => plan({ message }));
});

test("OpenSSL Ed25519 fee signatures bind the entire v1 message and appear after it", () => {
  const p = plan();
  const other = generateKeyPairSync("ed25519");
  for (const message of [
    registration().message,
    p.build(authorize(p.payload)),
  ]) {
    const signature = feeSign(message);
    const attach = (patch = {}) =>
      attachDevnetFeeSignature({ feePayer, message, signature, ...patch });
    const raw = Buffer.from(attach());
    assert.deepEqual(raw, Buffer.concat([message, signature]));
    assert.ok(
      verify(null, raw.subarray(0, -64), payer.publicKey, raw.subarray(-64)),
    );
    const altered = Buffer.from(signature);
    altered[63] ^= 1;
    for (const bad of [
      signature.subarray(1),
      altered,
      sign(null, message, other.privateKey),
    ])
      assert.throws(() => attach({ signature: bad }));
    assert.throws(() => attach({ feePayer: addressOf(other.publicKey) }));
    for (const index of [0, 1, 8, 42, message.length - 1]) {
      const modified = Buffer.from(message);
      modified[index] ^= 1;
      assert.throws(() => attach({ message: modified }));
    }
    assert.throws(() => attach({ message: raw }));
  }
});

test("refreshing blockhash or fee payer leaves Vector authorization intact but requires new outer signatures", () => {
  const p = plan();
  const sig = authorize(p.payload);
  const original = p.build(sig);
  const signature = feeSign(original);
  for (const patch of [
    { message: swap({ blockhash: bs58.encode(Buffer.alloc(32, 77)) }) },
    { feePayer: addressOf(generateKeyPairSync("ed25519").publicKey) },
  ]) {
    const refreshed = plan(patch);
    assert.deepEqual(refreshed.payload, p.payload);
    const message = refreshed.build(sig);
    assert.notDeepEqual(message, original);
    assert.throws(() =>
      attachDevnetFeeSignature({
        message,
        signature,
        feePayer: patch.feePayer ?? feePayer,
      }),
    );
  }
});

test("an identity point cannot serve as the Ed25519 fee payer", () => {
  const identity = bs58.encode(Buffer.concat([Buffer.of(1), Buffer.alloc(31)]));
  assert.throws(() => registration({ feePayer: identity }), /fee payer/);
  assert.throws(() => plan({ feePayer: identity }), /fee payer/);
});

test("Vector plans snapshot the ML-DSA key, nonce, message and signable payload", () => {
  const original = plan();
  const input = {
    publicKey: Buffer.from(publicKey),
    nonce: Buffer.from(nonce),
    message: swap(),
  };
  const p = plan(input);
  const other = ml_dsa44.keygen(Buffer.alloc(32, 77));
  input.publicKey.set(other.publicKey);
  input.nonce.fill(0);
  input.message.fill(0);
  p.payload.fill(0);
  p.nextNonce.fill(0);
  assert.throws(
    () => p.build(authorize(original.payload, other.secretKey)),
    /ML-DSA-44/,
  );
  const signature = authorize(original.payload);
  assert.deepEqual(p.build(signature), original.build(signature));
});
