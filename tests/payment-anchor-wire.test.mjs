import assert from "node:assert/strict";
import test from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  anchorMessage,
  decodeAnchor,
} from "../examples/solana/payment-anchor/wire.mjs";
import { createTransferMessage } from "../src/capsules/transfer.js";

const memoId = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const digest = "0123456789abcdef".repeat(4);
const terms = {
  sender: bs58.encode(ed25519.Point.BASE.toBytes()),
  recipient: bs58.encode(ed25519.Point.BASE.multiply(2n).toBytes()),
  recentBlockhash: bs58.encode(new Uint8Array(32).fill(0x39)),
  lamports: "1234567",
  format: "v0",
};
const transfer = (options = {}) => createTransferMessage({ ...terms, ...options });
const changed = (input, index) => {
  const bytes = input.slice();
  bytes[index] ^= 1;
  return bytes;
};

test("canonical v0 transfer keeps its keys, blockhash and instruction beside one Memo v2", () => {
  const plain = transfer();
  const anchored = anchorMessage(plain, digest);
  assert.equal(anchored.length, 267);
  assert.deepEqual([...anchored.subarray(0, 5)], [128, 1, 0, 2, 4]);
  assert.deepEqual(anchored.subarray(5, 101), plain.subarray(5, 101));
  assert.equal(bs58.encode(anchored.subarray(101, 133)), memoId);
  assert.equal(bs58.encode(anchored.subarray(133, 165)), terms.recentBlockhash);
  assert.equal(anchored[165], 2);
  assert.deepEqual(anchored.subarray(166, 183), plain.subarray(134, 151));
  assert.deepEqual([...anchored.subarray(183, 186)], [3, 0, 80]);
  assert.equal(
    new TextDecoder().decode(anchored.subarray(186, 266)),
    "qavvi:review:v1:" + digest,
  );
  assert.equal(anchored[266], 0);
  const decoded = decodeAnchor(anchored);
  anchored.fill(0);
  plain.fill(0);
  assert.equal(decoded.digest, digest);
  assert.deepEqual(decoded.message, transfer());
});

test("rejects invalid transfer terms, unsafe total debits and noncanonical inputs", () => {
  for (const input of [
    null,
    Array.from(transfer()),
    transfer({ format: "legacy" }),
    transfer({ lamports: String(Number.MAX_SAFE_INTEGER - 4999) }),
    transfer({ recipient: memoId }),
    transfer({ sender: memoId }),
    transfer({ recipient: bs58.encode(ed25519.Point.ZERO.toBytes()) }),
    transfer({ sender: bs58.encode(ed25519.Point.ZERO.toBytes()) }),
    transfer().fill(0, 101, 133),
    transfer().fill(0, 143, 151),
    transfer().copyWithin(37, 5, 37),
    ...[0, 1, 2, 3, 4, 69, 133, 134, 135, 136, 137, 138, 139, 151].map(
      (i) => changed(transfer(), i),
    ),
  ])
    assert.throws(() => anchorMessage(input, digest));
  for (const text of [
    digest.slice(1), digest + "a", digest.toUpperCase(), digest + "\n",
    "g".repeat(64), new String(digest), null, new Uint8Array(32),
  ])
    assert.throws(() => anchorMessage(transfer(), text));
  const max = transfer({ lamports: String(Number.MAX_SAFE_INTEGER - 5000) });
  assert.deepEqual(decodeAnchor(anchorMessage(max, digest)).message, max);
});

test("rejects all fixed-byte edits, malformed digests and framing changes", () => {
  const anchored = anchorMessage(transfer(), digest);
  for (const [start, end] of [[0, 5], [69, 133], [165, 175], [183, 202], [266, 267]])
    for (let i = start; i < end; i++)
      assert.throws(() => decodeAnchor(changed(anchored, i)), "byte " + i);
  for (const input of [
    null,
    Array.from(anchored),
    anchored.slice(1),
    Uint8Array.of(...anchored, 0),
    anchored.slice().fill(0x41, 202, 266),
    anchored.slice().fill(0, 175, 183),
    anchored.slice().fill(0, 133, 165),
    anchored.slice().copyWithin(37, 5, 37),
    anchored.slice().copyWithin(5, 101, 133),
  ])
    assert.throws(() => decodeAnchor(input));
});

test("the decoder preserves edits to variable fields for the caller to authenticate", () => {
  const anchored = anchorMessage(transfer(), digest);
  assert.notDeepEqual(decodeAnchor(changed(anchored, 175)).message, transfer());
  assert.notDeepEqual(decodeAnchor(changed(anchored, 133)).message, transfer());
  assert.notEqual(decodeAnchor(changed(anchored, 202)).digest, digest);
});
