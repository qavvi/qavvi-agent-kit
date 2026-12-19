// Signed wire inspection only. No account resolution, instruction approval,
// blockhash freshness check, submission or proof of settlement.
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { inspectTypedTransaction, SIMD_0759 } from "./typed-signers.js";

const domain = new TextEncoder().encode("solana-tx-message-v1");
const v2Header = 42;
const mlSignerBytes = 1 + 1 + 1312 + 2420;

function check(ok, reason = "Invalid Solana transaction layout.") {
  if (!ok) throw Error(reason);
}

function reader(bytes) {
  let position = 0;
  function take(length) {
    check(length <= bytes.length - position, "Truncated transaction.");
    const start = position;
    position += length;
    return bytes.subarray(start, position);
  }
  const byte = () => take(1)[0];
  // Legacy and v0 short_vec lengths must use their shortest encoding.
  // No three-byte count can fit in a 1232-byte packet.
  function count() {
    const low = byte();
    if (low < 128) return low;
    const high = byte();
    check(high > 0 && high < 128, "Invalid compact length.");
    const length = (low & 127) + (high << 7);
    check(length <= bytes.length - position, "Oversized compact length.");
    return length;
  }
  return {
    take,
    byte,
    count,
    position: () => position,
    address: () => bs58.encode(take(32)),
    finish: () =>
      check(position === bytes.length, "Trailing transaction bytes."),
  };
}

function instruction(accountKeys, programIndex, indices, data) {
  // In v0 only instruction accounts may use dynamically loaded addresses.
  check(
    programIndex > 0 && programIndex < accountKeys.length,
    "Invalid program index.",
  );
  return {
    programIndex,
    programId: accountKeys[programIndex],
    accountIndices: Array.from(indices),
    dataBytes: data.length,
    dataBase64: btoa(String.fromCharCode(...data)),
  };
}

function verifyEd25519(signature, message, address) {
  const publicKey = bs58.decode(address);
  try {
    // Match the typed signer's strict, prime-order Ed25519 profile.
    for (const bytes of [publicKey, signature.subarray(0, 32)]) {
      const point = ed25519.Point.fromBytes(bytes, false);
      if (point.isSmallOrder() || !point.isTorsionFree()) return false;
    }
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

function readLookups(r, staticCount) {
  const loaded = new Set();
  const lookups = Array.from({ length: r.count() }, () => {
    const accountKey = r.address();
    const writableIndices = Array.from(r.take(r.count()));
    const readonlyIndices = Array.from(r.take(r.count()));
    check(
      writableIndices.length + readonlyIndices.length > 0,
      "Empty address lookup.",
    );
    for (const index of [...writableIndices, ...readonlyIndices]) {
      const entry = accountKey + ":" + index;
      check(!loaded.has(entry), "Duplicate lookup entry.");
      loaded.add(entry);
    }
    return { accountKey, writableIndices, readonlyIndices };
  });
  check(staticCount + loaded.size <= 256, "Too many transaction accounts.");
  return { lookups, unresolvedAccountCount: loaded.size };
}

function readClassic(bytes) {
  check(bytes.length <= 1232, "Oversized legacy or v0 transaction.");
  const r = reader(bytes);
  const required = r.count();
  check(required > 0 && required <= 12, "Invalid signature count.");
  const signatures = Array.from({ length: required }, () => r.take(64));
  const message = bytes.subarray(r.position());
  const prefix = r.byte();
  const v0 = prefix === 0x80;
  check(v0 || prefix < 128, "Unsupported transaction version.");
  check((v0 ? r.byte() : prefix) === required, "Signature count mismatch.");
  const readonlySigned = r.byte();
  const readonlyUnsigned = r.byte();
  const staticCount = r.count();
  check(
    readonlySigned < required && required + readonlyUnsigned <= staticCount,
    "Invalid account permissions.",
  );
  const accountKeys = Array.from({ length: staticCount }, r.address);
  check(new Set(accountKeys).size === staticCount, "Duplicate account key.");
  const lifetime = r.address();
  const instructions = Array.from({ length: r.count() }, () =>
    instruction(accountKeys, r.byte(), r.take(r.count()), r.take(r.count())),
  );
  const { lookups, unresolvedAccountCount } = v0
    ? readLookups(r, staticCount)
    : { lookups: [], unresolvedAccountCount: 0 };
  r.finish();
  for (const { accountIndices } of instructions) {
    check(
      accountIndices.every((i) => i < staticCount + unresolvedAccountCount),
      "Invalid instruction account index.",
    );
  }
  const signers = signatures.map((signature, index) => {
    const address = accountKeys[index];
    check(
      verifyEd25519(signature, message, address),
      "Invalid Ed25519 signature.",
    );
    return {
      address,
      scheme: "Ed25519",
      writable: index < required - readonlySigned,
    };
  });
  return {
    version: v0 ? 0 : "legacy",
    format: v0 ? "v0" : "legacy",
    transactionId: bs58.encode(signatures[0]),
    messageBytes: message.length,
    config: null,
    lifetime,
    signers,
    accountKeys,
    readonlyUnsigned,
    instructions,
    lookups,
    unresolvedAccountCount,
  };
}

function readTyped(bytes) {
  // The existing verifier checks the entire message, all typed signatures,
  // address bindings, instruction indices and exact end of the wire.
  const tx = inspectTypedTransaction(bytes);
  check(
    tx.signers.every((s) => s.scheme !== "ML-DSA-44" || s.canonical),
    "The readiness profile requires canonical ML-DSA-44 signer addresses.",
  );
  const message = bytes.subarray(0, tx.messageBytes);
  const r = reader(message);
  r.take(v2Header);
  const accountKeys = Array.from({ length: tx.accountCount }, r.address);
  // Each configuration bit accounts for one 32-bit word, including both
  // halves of the optional 64-bit priority fee.
  for (let mask = tx.config.mask; mask; mask &= mask - 1) r.take(4);
  const headers = tx.programs.map(() => ({
    programIndex: r.byte(),
    accounts: r.byte(),
    dataBytes: r.byte() + 256 * r.byte(),
  }));
  const instructions = headers.map(({ programIndex, accounts, dataBytes }) =>
    instruction(accountKeys, programIndex, r.take(accounts), r.take(dataBytes)),
  );
  r.finish();
  return {
    version: 2,
    format: "v2",
    // Same message ID convention as the kit's pinned Edgenet v2 examples.
    transactionId: bytesToHex(blake3(concatBytes(domain, message))),
    messageBytes: message.length,
    config: tx.config,
    lifetime: tx.lifetime,
    signers: tx.signers.map(({ address, scheme, writable }) => ({
      address,
      scheme,
      writable,
    })),
    accountKeys,
    readonlyUnsigned: message[3],
    instructions,
    lookups: [],
    unresolvedAccountCount: 0,
  };
}

function project(tx) {
  const unavailable = (projectionUnavailableReason) => ({
    projection: null,
    projectionUnavailableReason,
  });
  if (tx.lookups.length)
    return unavailable("Address lookup tables have not been resolved.");
  if (
    tx.instructions.length > 64 ||
    tx.accountKeys.length > 64 ||
    tx.instructions.some((ix) => ix.accountIndices.length > 255)
  ) {
    return unavailable(
      "The original layout exceeds the v2 instruction or account limits.",
    );
  }
  const typed = tx.format === "v2";
  // Model a full v2 envelope, excluding signature-count and short_vec fields.
  // The two optional 32-bit limits follow this kit's Edgenet transfer profile.
  const messageBytes = typed
    ? tx.messageBytes
    : v2Header +
      32 * tx.accountKeys.length +
      8 +
      tx.instructions.reduce(
        (n, ix) => n + 4 + ix.accountIndices.length + ix.dataBytes,
        0,
      );
  const signerBytes = mlSignerBytes * tx.signers.length;
  const wireBytes = messageBytes + signerBytes;
  const limitBytes = SIMD_0759.maxBytes;
  return {
    projection: {
      messageBytes,
      signerBytes,
      wireBytes,
      limitBytes,
      remainingBytes: limitBytes - wireBytes,
      fitsSizeLimit: wireBytes <= limitBytes,
      assumptions: [
        "Every required signer uses a 3734-byte ML-DSA-44 entry.",
        typed
          ? "The v2 message length stays unchanged."
          : "Preserve all static key counts, instruction bytes and account indices. Model a 42-byte v2 header, two 32-bit resource limits and 4 bytes per instruction header.",
        "Size estimate only. No program, budget instruction or account migration is performed.",
      ],
    },
    projectionUnavailableReason: null,
  };
}

export function inspectReadiness(wire) {
  check(
    wire instanceof Uint8Array &&
      wire.length > 0 &&
      wire.length <= SIMD_0759.maxBytes,
    "Expected signed Solana transaction bytes.",
  );
  const bytes = new Uint8Array(wire);
  const { readonlyUnsigned, ...tx } =
    bytes[0] === SIMD_0759.versionByte ? readTyped(bytes) : readClassic(bytes);
  const writableAccountIndices = [];
  for (let i = 0; i < tx.accountKeys.length; i++) {
    const writable =
      i < tx.signers.length
        ? tx.signers[i].writable
        : i < tx.accountKeys.length - readonlyUnsigned;
    if (writable) writableAccountIndices.push(i);
  }
  const mlDsa44 = tx.signers.filter((s) => s.scheme === "ML-DSA-44").length;
  return {
    ...tx,
    wireBytes: bytes.length,
    writableAccountIndices,
    feePayer: tx.signers[0].address,
    feePayerScheme: tx.signers[0].scheme,
    signaturesVerified: true,
    mlDsa44,
    ed25519: tx.signers.length - mlDsa44,
    instructionCount: tx.instructions.length,
    lookupCount: tx.lookups.length,
    ...project(tx),
  };
}
