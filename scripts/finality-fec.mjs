// Offline fixture writer, separate from the SDK verifier. Follows Agave
// a2d903634284021235b00e57da3e26633c6046ad, ledger/src/shred/merkle.rs,
// ledger/src/shred/merkle_tree.rs, ledger/src/blockstore.rs and
// entry/src/block_component.rs. This generates a synthetic block component
// commitment. It does not simulate a bank, an entire PoH slot or actual votes.
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import bs58 from "bs58";

const hash = (...parts) =>
  createHash("sha256").update(Buffer.concat(parts)).digest();
const seed = (name) => hash(Buffer.from("qavvi-synthetic-fec:" + name));
function u64(value) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

// Agave's reed-solomon-erasure 6.0 encodes 32 data shards and 32 parity
// shards. Evaluate the order-31 interpolant at positions 32 through 63.
function multiply(a, b) {
  let result = 0;
  for (; b; b >>= 1) {
    if (b & 1) result ^= a;
    a = (a << 1) ^ (a & 128 ? 0x11d : 0);
  }
  return result;
}
const range = (length, fn) => Array.from({ length }, (_, i) => fn(i));
const products = range(256, (a) =>
  Uint8Array.from(range(256, (b) => multiply(a, b))),
);
const inverses = products.map((row) => row.indexOf(1));
export function parityMatrix() {
  return range(32, (r) =>
    Buffer.from(
      range(32, (d) => {
        let coefficient = 1;
        for (let j = 0; j < 32; j++) {
          if (j !== d) {
            const term = products[(32 + r) ^ j][inverses[d ^ j]];
            coefficient = products[coefficient][term];
          }
        }
        return coefficient;
      }),
    ),
  );
}
const coefficients = parityMatrix();

function levels(leaves, join) {
  const tree = [leaves];
  while (leaves.length > 1) {
    leaves = range(Math.ceil(leaves.length / 2), (i) =>
      join(leaves[i * 2], leaves[i * 2 + 1] ?? leaves[i * 2]),
    );
    tree.push(leaves);
  }
  return tree;
}

const leafPrefix = Buffer.from("\x00SOLANA_MERKLE_SHREDS_LEAF");
const nodePrefix = Buffer.from("\x01SOLANA_MERKLE_SHREDS_NODE");
const joinShreds = (a, b) =>
  hash(nodePrefix, a.subarray(0, 20), b.subarray(0, 20));

export function makeSet(
  chunk,
  slot,
  version,
  firstIndex,
  previous,
  last,
  key,
  referenceTick = 0,
  endsBatch = true,
) {
  if (chunk.length > 32 * 963)
    throw Error("Demo component must fit one FEC set.");
  const shreds = range(64, (i) => {
    const isData = i < 32;
    const position = i % 32;
    const shred = Buffer.alloc(isData ? 1203 : 1228);
    shred[64] = isData ? 0x96 : 0x66;
    shred.writeBigUInt64LE(slot, 65);
    shred.writeUInt32LE(firstIndex + position, 73);
    shred.writeUInt16LE(version, 77);
    shred.writeUInt32LE(firstIndex, 79);
    if (isData) {
      shred.writeUInt16LE(1, 83);
      shred[85] =
        referenceTick |
        (position === 31 && endsBatch ? (last ? 0xc0 : 0x40) : 0);
      const part = chunk.subarray(position * 963, (position + 1) * 963);
      shred.writeUInt16LE(88 + part.length, 86);
      shred.set(part, 88);
    } else {
      shred.writeUInt16LE(32, 83);
      shred.writeUInt16LE(32, 85);
      shred.writeUInt16LE(position, 87);
    }
    shred.set(previous, shred.length - 152);
    return shred;
  });
  // The erasure shard includes the data header, but excludes the signature,
  // chained root and proof. Coding headers are outside the parity region.
  for (let r = 0; r < 32; r++) {
    const coding = shreds[32 + r];
    for (let d = 0; d < 32; d++) {
      const times = products[coefficients[r][d]];
      for (let k = 0; k < 987; k++) coding[89 + k] ^= times[shreds[d][64 + k]];
    }
  }
  const tree = levels(
    shreds.map((shred) => hash(leafPrefix, shred.subarray(64, -120))),
    joinShreds,
  );
  const root = tree.at(-1)[0];
  const signature = sign(null, root, key);
  const data = shreds.slice(0, 32).map((shred, i) => {
    shred.set(signature);
    for (let level = 0; level < 6; level++) {
      const sibling = tree[level][(i >> level) ^ 1];
      shred.set(sibling.subarray(0, 20), 1083 + 20 * level);
    }
    return shred.toString("base64");
  });
  return { root, data };
}

function marker(kind, body) {
  // BlockMarkerV1 with a u16 length and versioned inner payload.
  const header = Buffer.alloc(14);
  header.writeUInt16LE(1, 8);
  header[10] = kind;
  header.writeUInt16LE(body.length + 1, 11);
  header[13] = 1;
  return Buffer.concat([header, body]);
}

function entry(wire) {
  // One hash step from a synthetic seed. Agave's entry signature tree uses
  // the full hashes and its own one-byte prefixes, separate from shred proofs.
  // SIMD-0759 at 74c5098 contributes just the raw ML-DSA-44 signature.
  const signatures =
    wire[0] === 0x82
      ? [wire.subarray(-2420)]
      : range(wire[0], (i) => wire.subarray(1 + 64 * i, 65 + 64 * i));
  const root = levels(
    signatures.map((s) => hash(Buffer.of(0), s)),
    (a, b) => hash(Buffer.of(1), a, b),
  ).at(-1)[0];
  const record = hash(seed("poh"), root);
  return Buffer.concat([u64(1n), u64(1n), record, u64(1n), wire]);
}

export function createDemoInclusion(wire, slot, shredVersion) {
  if (
    !(wire instanceof Uint8Array) ||
    (wire[0] === 0x82
      ? wire.length !== 3898 || wire[1] !== 1 || wire[164] !== 1
      : wire.length > 1232 ||
        !wire[0] ||
        wire[0] > 12 ||
        wire.length <= 1 + wire[0] * 64)
  )
    throw Error(
      "Expected a signed legacy, v0 or single-signer Edgenet transfer fixture.",
    );
  return createDemoBatchInclusion(entry(wire), slot, shredVersion);
}

// Test-only entry point for conformance vectors and malformed batches.
export function createDemoBatchInclusion(batchBytes, slot, shredVersion) {
  const capacity = 32 * 963;
  if (
    !(batchBytes instanceof Uint8Array) ||
    !batchBytes.length ||
    batchBytes.length > 2 * capacity
  )
    throw Error("Expected block component bytes.");
  if (
    typeof slot !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(slot) ||
    BigInt(slot) > 0xffffffffffffffffn ||
    !Number.isInteger(shredVersion) ||
    shredVersion < 0 ||
    shredVersion > 65535
  )
    throw Error("Invalid fixture context.");
  const height = BigInt(slot);
  const parent = u64(height - 1n);
  const parentId = seed("parent");
  const header = marker(1, Buffer.concat([parent, parentId]));
  const footer = marker(
    0,
    Buffer.concat([seed("bank"), u64(1n), Buffer.alloc(4)]),
  );
  const { privateKey } = generateKeyPairSync("ed25519");
  const first = makeSet(
    header,
    height,
    shredVersion,
    0,
    parentId,
    false,
    privateKey,
  );
  const roots = [first.root];
  const dataShreds = [];
  for (let offset = 0; offset < batchBytes.length; offset += capacity) {
    const batch = makeSet(
      batchBytes.subarray(offset, offset + capacity),
      height,
      shredVersion,
      32 * roots.length,
      roots.at(-1),
      false,
      privateKey,
      0,
      offset + capacity >= batchBytes.length,
    );
    roots.push(batch.root);
    dataShreds.push(...batch.data);
  }
  const last = makeSet(
    footer,
    height,
    shredVersion,
    32 * roots.length,
    roots.at(-1),
    true,
    privateKey,
  );
  roots.push(last.root);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(roots.length);
  const parentLeaf = hash(parent, parentId, count);
  const blockId = levels([...roots, parentLeaf], joinShreds).at(-1)[0];
  return {
    proof: {
      parentSlot: String(height - 1n),
      parentBlockId: bs58.encode(parentId),
      fecRoots: roots.map((root) => bs58.encode(root)),
      dataShreds,
      previousShred: first.data.at(-1),
    },
    fullDataShreds: [...first.data, ...dataShreds, ...last.data],
    blockId: bs58.encode(blockId),
    firstShredIndex: 32,
    entryIndex: 0,
    transactionIndex: 0,
  };
}
