// Physical byte inclusion for an independently authenticated Alpenglow block.
// Agave a2d903634284021235b00e57da3e26633c6046ad, ledger/src/blockstore.rs
// build_double_merkle_tree, ledger/src/shred/merkle{,_tree}.rs and
// entry/src/block_component_parser.rs. No reliance on an RPC's transaction list.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { address, fields } from "./wire.js";
import { binary, block } from "./finality-core.js";

const equalBytes = (a, b) =>
  a.length === b.length && a.every((v, i) => v === b[i]);
const leafPrefix = new TextEncoder().encode("\x00SOLANA_MERKLE_SHREDS_LEAF");
const nodePrefix = new TextEncoder().encode("\x01SOLANA_MERKLE_SHREDS_NODE");
const maxShreds = 32768;
const dataPerSet = 32;
const payloadSize = 1203;
const headerSize = 88;

function check(ok, reason = "Invalid Solana inclusion proof.") {
  if (!ok) throw Error(reason);
}

// Agave uses the first 20 bytes of each child in BOTH trees. FEC roots
// are leaves in the outer tree and are not hashed with the leaf prefix again.
function join(left, right) {
  return sha256
    .create()
    .update(nodePrefix)
    .update(left.subarray(0, 20))
    .update(right.subarray(0, 20))
    .digest();
}

function parseProof(input) {
  const { parentSlot, parentBlockId, fecRoots, dataShreds, previousShred } =
    fields(input, [
      "parentSlot",
      "parentBlockId",
      "fecRoots",
      "dataShreds",
      "previousShred",
    ]);
  const { blockId, roots } = computeBlockCommitment(
    parentSlot,
    parentBlockId,
    fecRoots,
  );
  check(
    Array.isArray(dataShreds) &&
      dataShreds.length > 0 &&
      dataShreds.length <= roots.length * dataPerSet &&
      dataShreds.length % dataPerSet === 0,
    "Expected one complete entry batch of data shreds.",
  );
  return { blockId, parentSlot, roots, dataShreds, previousShred };
}

// Shared with the ancestry verifier. This hashes committed parent metadata
// and FEC roots only. A caller must authenticate the resulting child ID.
export function computeBlockCommitment(parentSlot, parentBlockId, fecRoots) {
  block({ slot: parentSlot, blockId: parentBlockId });
  const count = Array.isArray(fecRoots) && fecRoots.length;
  check(
    Number.isInteger(count) && count > 0 && count <= maxShreds / dataPerSet,
  );
  const roots = [];
  for (let i = 0; i < count; i++) {
    const text = Object.getOwnPropertyDescriptor(fecRoots, i)?.value;
    roots.push(bs58.decode(address(text)));
  }
  // The count belongs inside this digest. In particular an odd-sized tree
  // duplicates the last child, so its depth cannot authenticate a set count.
  const parent = new Uint8Array(44);
  const view = new DataView(parent.buffer);
  view.setBigUint64(0, BigInt(parentSlot), true);
  parent.set(bs58.decode(parentBlockId), 8);
  view.setUint32(40, roots.length, true);
  let level = [...roots, sha256(parent)];
  while (level.length > 1) {
    const next = [];
    for (let i = 0; i < level.length; i += 2)
      next.push(join(level[i], level[i + 1] ?? level[i]));
    level = next;
  }
  return { blockId: bs58.encode(level[0]), roots };
}

// Internal assembly helper only. Never use the result as the verifier's pin.
export function deriveInclusionBlockId(proof) {
  return parseProof(proof).blockId;
}

function dataShred(bytes) {
  check(
    bytes instanceof Uint8Array && bytes.length === payloadSize,
    "Invalid data shred size.",
  );
  const variant = bytes[64];
  check(
    variant === 0x96 || variant === 0xb6,
    "Expected a chained, six-level Merkle data shred.",
  );
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const slot = view.getBigUint64(65, true);
  const index = view.getUint32(73, true);
  const shredVersion = view.getUint16(77, true);
  const fecSetIndex = view.getUint32(79, true);
  const parentOffset = view.getUint16(83, true);
  const flags = bytes[85];
  const size = view.getUint16(86, true);
  const batchComplete = !!(flags & 0x40);
  const lastInSlot = !!(flags & 0x80);
  check(
    index < maxShreds &&
      fecSetIndex === index - (index % dataPerSet) &&
      parentOffset > 0 &&
      BigInt(parentOffset) <= slot &&
      (!lastInSlot || batchComplete) &&
      (!batchComplete || index % dataPerSet === dataPerSet - 1),
    "Invalid data shred header.",
  );

  // The leader signature and optional retransmitter signature are outside
  // the committed slice. The size field, padding and chained root are inside.
  const proofStart = payloadSize - 6 * 20 - (variant === 0xb6 ? 64 : 0);
  const capacityEnd = proofStart - 32;
  check(
    size >= headerSize && size <= capacityEnd,
    "Invalid data shred payload length.",
  );
  let hash = sha256
    .create()
    .update(leafPrefix)
    .update(bytes.subarray(64, proofStart))
    .digest();
  let position = index - fecSetIndex;
  for (let i = proofStart; i < proofStart + 120; i += 20) {
    const sibling = bytes.subarray(i, i + 20);
    hash = position & 1 ? join(sibling, hash) : join(hash, sibling);
    position >>>= 1;
  }
  return {
    slot: String(slot),
    index,
    shredVersion,
    fecSetIndex,
    variant,
    parentOffset,
    batchComplete,
    lastInSlot,
    root: hash,
    chainedRoot: bytes.subarray(capacityEnd, proofStart),
    data: bytes.subarray(headerSize, size),
    full: size === capacityEnd,
  };
}

export function inspectDataShred(bytes) {
  const {
    slot,
    index,
    shredVersion,
    fecSetIndex,
    batchComplete,
    lastInSlot,
    root,
  } = dataShred(bytes);
  return Object.freeze({
    slot,
    index,
    shredVersion,
    fecSetIndex,
    batchComplete,
    lastInSlot,
    fecRoot: bs58.encode(root),
  });
}

function readBatch({ dataShreds, previousShred, roots }, slot, shredVersion) {
  function authenticated(text) {
    const shred = dataShred(binary(text, [payloadSize]));
    const root = roots[shred.fecSetIndex / dataPerSet];
    check(
      shred.slot === slot &&
        shred.shredVersion === shredVersion &&
        root &&
        equalBytes(shred.root, root),
      "Shred does not match the requested block.",
    );
    check(
      shred.lastInSlot === (shred.index === roots.length * dataPerSet - 1),
      "Inconsistent slot completion flag.",
    );
    return shred;
  }
  // A Merkle path for a middle fragment alone cannot establish that this
  // fragment starts an entry batch. Authenticate the preceding delimiter.
  let firstShredIndex = 0;
  if (previousShred !== null) {
    const previous = authenticated(previousShred);
    check(
      previous.batchComplete && !previous.lastInSlot,
      "Missing preceding batch boundary.",
    );
    firstShredIndex = previous.index + 1;
  }
  const length = dataShreds.length;
  check(firstShredIndex + length <= roots.length * dataPerSet);
  const bytes = new Uint8Array(length * 963);
  let offset = 0,
    first,
    partial = false;
  for (let i = 0; i < length; i++) {
    const shred = authenticated(
      Object.getOwnPropertyDescriptor(dataShreds, i)?.value,
    );
    check(
      shred.index === firstShredIndex + i &&
        shred.batchComplete === (i === length - 1),
      "Data shreds must cover exactly one contiguous entry batch.",
    );
    if (i % dataPerSet === 0) first = shred;
    check(
      shred.variant === first.variant &&
        shred.parentOffset === first.parentOffset &&
        equalBytes(shred.chainedRoot, first.chainedRoot),
      "Inconsistent FEC set.",
    );
    check(!partial || !shred.data.length, "Unexpected payload after padding.");
    if (!shred.full) {
      check(
        i >= length - dataPerSet,
        "Short data shred before the final FEC set.",
      );
      partial = true;
    }
    bytes.set(shred.data, offset);
    offset += shred.data.length;
  }
  return { bytes: bytes.subarray(0, offset), firstShredIndex };
}

// Parse frame boundaries from the authenticated batch start. Do not search
// for a signature or a byte substring, which may be instruction payload data.
// Legacy, v0 and v1 follow agave-transaction-view 10.1.0. V2 framing follows
// SIMD-0759. The 8192-byte cap allows the Edgenet profile of SIMD-0742.
// Framing alone does not assert that these formats are active on a cluster.
function locate(bytes, transaction) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  function take(n) {
    const start = pos;
    pos += n;
    check(pos <= bytes.length, "Truncated entry batch.");
    return start;
  }
  const byte = () => bytes[take(1)];
  function count() {
    const value = view.getBigUint64(take(8), true);
    check(value <= BigInt(bytes.length - pos), "Oversized entry batch count.");
    return Number(value);
  }
  // Only one or two bytes are possible for a valid 1232-byte packet.
  function short() {
    const low = byte();
    if (low < 128) return low;
    const high = byte();
    check(high > 0 && high < 128, "Invalid compact transaction length.");
    return (low & 127) + (high << 7);
  }
  function legacy(signatures) {
    check(signatures > 0);
    take(signatures * 64);
    const prefix = byte();
    const versioned = prefix === 0x80;
    const required = versioned ? byte() : prefix;
    check(required === signatures, "Unsupported transaction header.");
    const signedReadonly = byte(),
      unsignedReadonly = byte(),
      accounts = byte();
    check(
      signedReadonly < required &&
        accounts >= required + unsignedReadonly &&
        accounts <= 38,
    );
    take(32 * accounts + 32);
    const instructions = short();
    for (let i = 0; i < instructions; i++) {
      take(1);
      take(short());
      take(short());
    }
    if (versioned) {
      const lookups = byte();
      check(lookups <= 31);
      for (let i = 0; i < lookups; i++) {
        take(32);
        take(short());
        take(short());
      }
    }
  }
  function modern(version) {
    check(
      version === 0x81 || version === 0x82,
      "Unsupported transaction version.",
    );
    const required = byte(),
      signedReadonly = byte(),
      unsignedReadonly = byte();
    let mask = view.getUint32(take(4), true);
    check(
      mask <= 31 && ((mask & 3) === 0 || (mask & 3) === 3),
      "Unsupported transaction configuration.",
    );
    take(32);
    const instructions = byte(),
      accounts = byte();
    check(signedReadonly < required && accounts >= required + unsignedReadonly);
    take(accounts * 32);
    for (; mask; mask &= mask - 1) take(4);
    let size = 0;
    for (let i = 0; i < instructions; i++) {
      take(1);
      size += byte() + view.getUint16(take(2), true);
    }
    take(size);
    if (version === 0x81) {
      take(required * 64);
      return;
    }
    for (let i = 0; i < required; i++) {
      const scheme = byte();
      check(scheme === 0 || scheme === 1, "Unsupported typed signer.");
      take(scheme === 0 ? 64 : 1 + 1312 + 2420);
    }
  }

  const entries = count();
  check(entries > 0, "Block markers cannot prove transaction inclusion.");
  let found;
  for (let entryIndex = 0; entryIndex < entries; entryIndex++) {
    take(8 + 32);
    const n = count();
    for (let transactionIndex = 0; transactionIndex < n; transactionIndex++) {
      const start = pos;
      const tag = byte();
      if (tag < 128) legacy(tag);
      else modern(tag);
      check(pos - start <= (tag < 128 ? 1232 : 8192), "Oversized transaction.");
      if (
        pos - start === transaction.length &&
        equalBytes(bytes.subarray(start, pos), transaction)
      ) {
        check(!found, "Ambiguous transaction position in entry batch.");
        found = { entryIndex, transactionIndex };
      }
    }
  }
  check(pos === bytes.length, "Unexpected trailing entry bytes.");
  check(found, "Exact transaction absent from entry batch.");
  return found;
}

export function verifyTransactionInclusion(proof, target, transaction) {
  const { slot, blockId, shredVersion } = fields(target, [
    "slot",
    "blockId",
    "shredVersion",
  ]);
  block({ slot, blockId });
  check(
    Number.isInteger(shredVersion) &&
      shredVersion >= 0 &&
      shredVersion <= 65535,
  );
  check(
    transaction instanceof Uint8Array &&
      ArrayBuffer.isView(transaction) &&
      transaction.buffer instanceof ArrayBuffer &&
      transaction.byteLength > 0 &&
      transaction.byteLength <= 8192,
    "Expected a complete serialized Solana transaction.",
  );
  const expected = new Uint8Array(transaction);
  check(expected.length > 0 && expected.length <= 8192);
  const parsed = parseProof(proof);
  check(
    BigInt(parsed.parentSlot) < BigInt(slot) && parsed.blockId === blockId,
    "Double Merkle root does not match the requested block.",
  );
  const { bytes, firstShredIndex } = readBatch(parsed, slot, shredVersion);
  const position = locate(bytes, expected);
  return Object.freeze({
    slot,
    blockId,
    shredVersion,
    firstShredIndex,
    ...position,
    transactionDigest: bytesToHex(sha256(expected)),
    transactionInclusionVerified: true,
    executionVerified: false,
  });
}
