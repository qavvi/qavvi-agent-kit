import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";

// Isolated offline wire-format preview. No signer, wallet, transport or
// settlement imports. Changing the revision requires reviewing both SIMDs.
export const SIMD_0759_PREVIEW = Object.freeze({
  proposal: "SIMD-0759",
  revision: "7058bab1f6cdce3dd1e33a7f7b1e9e3175daa7d5",
  layoutRevision: "1974773ff2279699b534e41934248c40a1413bfa",
  versionByte: 130,
  maxBytes: 8192,
  previewOnly: true,
  broadcastSupported: false,
});

const system = new Uint8Array(32);
const seed = new TextEncoder().encode("typed-signer");
const marker = new TextEncoder().encode("ProgramDerivedAddress");

function check(ok, why) {
  if (!ok) throw Error(why);
}

// Unlike ordinary keys, the System Program ID consists of 32 zeroes.
// Solana's PDA decompression check accepts noncanonical curve encodings.
function candidate(digest, bump) {
  const bytes = sha256(
    concatBytes(
      seed,
      Uint8Array.of(1),
      digest,
      Uint8Array.of(bump),
      system,
      marker,
    ),
  );
  try {
    ed25519.Point.fromBytes(bytes, true);
  } catch {
    return bs58.encode(bytes);
  }
  return null;
}

export function deriveMlDsa44Address(publicKey, bump) {
  check(
    publicKey instanceof Uint8Array && publicKey.length === 1312,
    "Expected a 1312-byte ML-DSA-44 public key.",
  );
  check(
    bump === undefined || (Number.isInteger(bump) && bump >= 0 && bump <= 255),
    "Expected an unsigned byte for the signer bump.",
  );
  const digest = sha256(new Uint8Array(publicKey));
  for (let i = 255; i >= 0; i--) {
    const canonical = candidate(digest, i);
    if (canonical === null) continue;
    // Wallets should choose the highest off-curve bump. The pinned draft
    // accepts other off-curve bumps bound to their corresponding addresses.
    const chosen = bump ?? i;
    const address = chosen === i ? canonical : candidate(digest, chosen);
    check(address !== null, "Typed signer address must be off curve.");
    return Object.freeze({ address, bump: chosen, canonical: chosen === i });
  }
  throw Error("No off-curve signer address.");
}

function cursor(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  function take(length) {
    const start = offset;
    offset += length;
    check(offset <= bytes.length, "Truncated typed transaction.");
    return start;
  }
  return {
    position: () => offset,
    slice: (n) => bytes.subarray(take(n), offset),
    byte: () => view.getUint8(take(1)),
    u16: () => view.getUint16(take(2), true),
    u32: () => view.getUint32(take(4), true),
    u64: () => view.getBigUint64(take(8), true),
  };
}

function readConfig(reader, mask) {
  check(
    mask <= 31 && ((mask & 3) === 0 || (mask & 3) === 3),
    "Unknown or incomplete v1 configuration mask.",
  );
  const priorityFeeLamports = mask & 3 ? reader.u64().toString() : "0";
  const computeUnitLimit = mask & 4 ? reader.u32() : 0;
  const loadedAccountsDataSizeLimit = mask & 8 ? reader.u32() : 0;
  const heapBytes = mask & 16 ? reader.u32() : 32768;
  check(
    heapBytes >= 32768 && heapBytes <= 262144 && heapBytes % 1024 === 0,
    "Invalid v1 heap request.",
  );
  return Object.freeze({
    mask,
    priorityFeeLamports,
    computeUnitLimit,
    loadedAccountsDataSizeLimit,
    heapBytes,
  });
}

// Parse the full SIMD-0385 message rather than searching for a signature
// marker. All instruction headers precede the concatenated payloads.
function readMessage(reader) {
  check(
    reader.byte() === SIMD_0759_PREVIEW.versionByte,
    "Expected a version 2 transaction.",
  );
  const required = reader.byte(),
    readonlySigned = reader.byte(),
    readonlyUnsigned = reader.byte();
  check(
    required <= 12 && readonlySigned < required,
    "Invalid signer count or read-only fee payer.",
  );
  const mask = reader.u32();
  const lifetime = bs58.encode(reader.slice(32));
  const instructions = reader.byte(),
    addresses = reader.byte();
  check(
    instructions <= 64 &&
      addresses <= 64 &&
      addresses >= required + readonlyUnsigned,
    "Invalid v1 instruction or address count.",
  );
  const keys = Array.from({ length: addresses }, () =>
    bs58.encode(reader.slice(32)),
  );
  check(new Set(keys).size === keys.length, "Duplicate transaction address.");
  const config = readConfig(reader, mask);
  const headers = Array.from({ length: instructions }, () => {
    const program = reader.byte();
    check(
      program > 0 && program < addresses,
      "Invalid instruction program index.",
    );
    return { program, accounts: reader.byte(), dataBytes: reader.u16() };
  });
  const programs = [];
  for (const header of headers) {
    const indices = reader.slice(header.accounts);
    check(
      indices.every((index) => index < addresses),
      "Invalid instruction account index.",
    );
    reader.slice(header.dataBytes);
    programs.push(keys[header.program]);
  }
  return {
    keys,
    required,
    readonlySigned,
    config,
    lifetime,
    programs: Object.freeze(programs),
  };
}

// Restrict the preview to ordinary prime-order Ed25519 keys and R values.
function verifyEd25519(signature, message, key) {
  try {
    for (const bytes of [key, signature.subarray(0, 32)]) {
      const point = ed25519.Point.fromBytes(bytes, false);
      if (point.isSmallOrder() || !point.isTorsionFree()) return false;
    }
    return ed25519.verify(signature, message, key, { zip215: false });
  } catch {
    return false;
  }
}

function readSigner(reader, message, account, writable) {
  const scheme = reader.byte();
  if (scheme === 0) {
    check(
      verifyEd25519(reader.slice(64), message, bs58.decode(account)),
      "Invalid Ed25519 signature.",
    );
    return Object.freeze({ scheme: "Ed25519", address: account, writable });
  }
  check(scheme === 1, "Unknown SIMD-0759 signature scheme.");
  const bump = reader.byte(),
    publicKey = reader.slice(1312),
    signature = reader.slice(2420);
  const signer = deriveMlDsa44Address(publicKey, bump);
  check(
    signer.address === account,
    "ML-DSA-44 key or bump does not match the signer address.",
  );
  // Pure FIPS 204, empty context, no prehash. The signed bytes include 0x82.
  check(
    ml_dsa44.verify(signature, message, publicKey),
    "Invalid ML-DSA-44 signature.",
  );
  return Object.freeze({ scheme: "ML-DSA-44", ...signer, writable });
}

export function inspectTypedTransaction(wire) {
  check(
    wire instanceof Uint8Array &&
      wire.length > 0 &&
      wire.length <= SIMD_0759_PREVIEW.maxBytes,
    "Expected up to 8192 bytes of a typed transaction.",
  );
  const bytes = new Uint8Array(wire);
  const reader = cursor(bytes);
  const { keys, required, readonlySigned, config, lifetime, programs } =
    readMessage(reader);
  const message = bytes.subarray(0, reader.position());
  const signers = keys
    .slice(0, required)
    .map((key, index) =>
      readSigner(reader, message, key, index < required - readonlySigned),
    );
  check(
    reader.position() === bytes.length,
    "Trailing data after typed signatures.",
  );
  return Object.freeze({
    ...SIMD_0759_PREVIEW,
    messageBytes: message.length,
    transactionBytes: bytes.length,
    messageSha256: bytesToHex(sha256(message)),
    lifetime,
    config,
    programs,
    accountCount: keys.length,
    feePayer: signers[0],
    signers: Object.freeze(signers),
    allMlDsa44: signers.every((s) => s.scheme === "ML-DSA-44"),
    signaturesVerified: true,
  });
}
