// Solana v1 (SIMD-0385), limited to one fee payer, no lookups and the
// single-key Vector deployment used by Solana Keychain on devnet.
// Wire references and pinned revisions are in docs/pq-swaps.md.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { address, findPda, parseInstruction } from "./wire.js";

export const vectorProgram = "74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv";
export const vectorData = "4QGrtQkj1ofFfNGZzFSsMXUZBXeXWpQepgx4AANhCLQS";
const system = "11111111111111111111111111111111";
const sysvar = "Sysvar1nstructions1111111111111111111111111";
const utf = (s) => new TextEncoder().encode(s);
const u8 = (...a) => Uint8Array.of(...a);
const u16 = (n) => u8(n, n >>> 8);
const u32 = (n) => u8(n, n >>> 8, n >>> 16, n >>> 24);
const concat = (...parts) => {
  const output = new Uint8Array(parts.reduce((n, b) => n + b.length, 0));
  let cursor = 0;
  for (const p of parts) {
    output.set(p, cursor);
    cursor += p.length;
  }
  return output;
};
export function requirePq(ok, reason) {
  if (!ok) throw Error(reason);
}
export function equalBytes(a, b) {
  return (
    a instanceof Uint8Array &&
    b instanceof Uint8Array &&
    a.length === b.length &&
    a.every((x, i) => x === b[i])
  );
}
export function copyBytes(value, size) {
  requirePq(
    value instanceof Uint8Array && value.length === size,
    "Unexpected byte length.",
  );
  return Uint8Array.from(value);
}
export function deriveDevnetVector(publicKey) {
  const seed = sha256(copyBytes(publicKey, 1312));
  return findPda([utf("vector"), u8(5), seed], vectorProgram).address;
}
function meta(address, writable = false, signer = false) {
  return { address, writable, signer };
}
function assertPayer(feePayer) {
  const point = ed25519.Point.fromHex(bs58.decode(address(feePayer)));
  requirePq(
    !point.isSmallOrder() && point.isTorsionFree(),
    "Invalid fee payer.",
  );
}
// Internal only. A v1 envelope in which every instruction targets one
// program and the only transaction-level signer is the fee payer.
export function packSingleProgramV1(
  program,
  feePayer,
  blockhash,
  ixs,
  compute,
) {
  return packProgramSequenceV1(
    feePayer,
    blockhash,
    ixs.map((ix) => ({ ...ix, program })),
    compute,
  );
}

// Internal, explicit instructions only. Registration also creates the two
// vault ATAs atomically so the operator can retire before funding.
export function packProgramSequenceV1(feePayer, blockhash, ixs, compute) {
  assertPayer(feePayer);
  const writable = new Set([feePayer]),
    readonly = new Set();
  for (const ix of ixs) {
    for (const key of ix.keys) {
      requirePq(
        key.signer === (key.address === feePayer),
        "Unexpected outer signer.",
      );
      (key.writable ? writable : readonly).add(key.address);
    }
  }
  for (const { program } of ixs) {
    requirePq(!writable.has(program), "Program must be read-only.");
    readonly.add(address(program));
  }
  for (const key of writable) readonly.delete(key);
  const keys = [...writable, ...readonly];
  const msg = concat(
    u8(129, 1, 0, readonly.size),
    u32(12),
    bs58.decode(address(blockhash)),
    u8(ixs.length, keys.length),
    ...keys.map((k) => bs58.decode(k)),
    u32(compute),
    u32(64 * 1024 * 1024),
    ...ixs.map((ix) =>
      concat(u8(keys.indexOf(ix.program), ix.keys.length), u16(ix.data.length)),
    ),
    ...ixs.map((ix) =>
      concat(u8(...ix.keys.map((k) => keys.indexOf(k.address))), ix.data),
    ),
  );
  requirePq(msg.length + 64 <= 4096, "Exceeded Solana v1 transaction limit.");
  return msg;
}
function pack(feePayer, blockhash, ixs, compute) {
  return packSingleProgramV1(vectorProgram, feePayer, blockhash, ixs, compute);
}
export function createDevnetVectorRegistration({
  publicKey,
  feePayer,
  recentBlockhash,
}) {
  const identity = copyBytes(publicKey, 1312);
  const authority = deriveDevnetVector(identity);
  const keys = [
    meta(feePayer, true, true),
    meta(authority, true),
    meta(system),
  ];
  // ML-DSA's prepared key exceeds the per-instruction allocation limit.
  const message = pack(
    feePayer,
    recentBlockhash,
    [concat(u8(2, 5), identity), u8(2), u8(2)].map((data) => ({ keys, data })),
    1400000,
  );
  return { message, authority };
}
export function attachDevnetFeeSignature({ message, signature, feePayer }) {
  requirePq(
    message instanceof Uint8Array &&
      message.length >= 74 &&
      message.length + 64 <= 4096 &&
      message[0] === 129 &&
      message[1] === 1 &&
      bs58.encode(message.subarray(42, 74)) === address(feePayer),
    "Invalid fee payer or message.",
  );
  assertPayer(feePayer);
  const sig = copyBytes(signature, 64);
  requirePq(
    ed25519.verify(sig, message, bs58.decode(feePayer), { zip215: false }),
    "Invalid fee payer signature.",
  );
  return concat(message, sig);
}
// Vector authenticates the instructions sysvar, whose effective account flags
// apply across both top-level instructions. Only the signature itself is cut.
// The first offset and the second offset still account for all 2420 bytes.
export function vectorPlan({
  publicKey,
  nonce,
  validUntil,
  feePayer,
  message,
}) {
  const key = copyBytes(publicKey, 1312);
  const sender = deriveDevnetVector(key);
  const fixedNonce = copyBytes(nonce, 32);
  const inner = parseInstruction(message);
  assertPayer(feePayer);
  requirePq(
    ![
      sysvar,
      vectorProgram,
      inner.program,
      ...inner.accounts.map((k) => k.address),
    ].includes(feePayer),
    "Fee payer cannot participate in the inner swap.",
  );
  requirePq(
    inner.sender === sender &&
      inner.accounts.length === 13 &&
      inner.data.length === 24 &&
      inner.program === "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb",
    "Expected a direct devnet swap owned by the ML-DSA account.",
  );
  requirePq(
    Number.isSafeInteger(validUntil) && validUntil > 0,
    "A finite expiry slot is required.",
  );
  const expiry = new Uint8Array(8);
  new DataView(expiry.buffer).setBigUint64(0, BigInt(validUntil), true);
  const advance = {
    keys: [meta(sender, true), meta(sysvar)],
    data: concat(u8(0), expiry),
  };
  const pass = {
    keys: [
      meta(sysvar),
      meta(sender, true),
      meta(inner.program),
      ...inner.accounts.map((k) => meta(k.address, k.writable)),
    ],
    data: concat(u8(1, 1, 0, 1, 13, 24, 0), inner.data),
  };
  const record = ({ keys, data }, extra) =>
    concat(
      u16(keys.length),
      ...keys.map((k) =>
        concat(u8(k.writable ? 2 : 0), bs58.decode(k.address)),
      ),
      bs58.decode(vectorProgram),
      u16(data.length + extra),
      data,
    );
  const first = record(advance, 2420);
  const commitment = sha256(
    concat(
      u16(2),
      u16(6),
      u16(6 + first.length + 2420),
      first,
      record(pass, 0),
      u16(0),
    ),
  );
  const digest = sha256(concat(commitment, fixedNonce, bs58.decode(sender)));
  const payload = concat(utf("vector:"), digest);
  function build(signature) {
    const sig = copyBytes(signature, 2420);
    requirePq(
      ml_dsa44.verify(sig, payload, key),
      "Invalid ML-DSA-44 authorization.",
    );
    return pack(
      feePayer,
      inner.recentBlockhash,
      [{ ...advance, data: concat(advance.data, sig) }, pass],
      600000,
    );
  }
  return { payload: payload.slice(), nextNonce: digest, build };
}
