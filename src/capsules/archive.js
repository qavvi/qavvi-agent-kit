// A password protects the file at rest. The independent worker pin authenticates
// the review on both paths. No keys, hints or transaction metadata in the header.
import { verifySolanaReview } from "./review.js";
import { fields } from "./wire.js";

export const encryptedReviewVersion = "qavvi-encrypted-solana-review-v1";
const text = new TextEncoder();
const context = text.encode(encryptedReviewVersion);
const max = 65536;
const fail =
  "Cannot open this review. Check the file, passphrase, worker fingerprint and any required TDX measurements.";

function encode(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192)
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function decode(value, min, limit = min) {
  if (typeof value !== "string" || value.length > 4 * Math.ceil(limit / 3))
    throw Error(fail);
  const bytes = Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  if (bytes.length < min || bytes.length > limit || encode(bytes) !== value)
    throw Error(fail);
  return bytes;
}

async function derive(passphrase, salt, usage) {
  if (
    typeof passphrase !== "string" ||
    passphrase.length > 1024 ||
    Array.from(passphrase.trim()).length < 12 ||
    /[\r\n\u0000]/u.test(passphrase) ||
    !passphrase.isWellFormed()
  )
    throw Error(
      "Use a unique passphrase of at least 12 characters on one line.",
    );
  const secret = text.encode(passphrase);
  try {
    const material = await crypto.subtle.importKey(
      "raw",
      secret,
      "PBKDF2",
      false,
      ["deriveKey"],
    );
    return await crypto.subtle.deriveKey(
      { name: "PBKDF2", iterations: 600_000, hash: "SHA-256", salt },
      material,
      { name: "AES-GCM", length: 256 },
      false,
      [usage],
    );
  } finally {
    secret.fill(0);
  }
}

async function authenticate(review, workerPin, verifyHardware) {
  // Verify the exact object that survives serialization. The archived message
  // itself is only a historical reference, never a proposed signing candidate.
  const result = await verifySolanaReview({
    review,
    workerPin,
    verifyHardware,
    candidate: decode(review?.message, 1, 1167),
  });
  if (!result.matches) throw Error(fail);
}

export async function encryptSolanaReview({
  review,
  workerPin,
  verifyHardware,
  passphrase,
}) {
  const snapshot = structuredClone(review);
  const bytes = text.encode(JSON.stringify(snapshot));
  try {
    if (bytes.length > max) throw Error("Review exceeds 64 KiB.");
    await authenticate(
      JSON.parse(new TextDecoder().decode(bytes)),
      workerPin,
      verifyHardware,
    ).catch(() => {
      throw Error(
        "Cannot encrypt an unverified review. Check the worker fingerprint and required TDX measurements.",
      );
    });
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await derive(passphrase, salt, "encrypt");
    const ciphertext = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: context, tagLength: 128 },
      key,
      bytes,
    );
    return Object.freeze({
      version: encryptedReviewVersion,
      salt: encode(salt),
      iv: encode(iv),
      ciphertext: encode(new Uint8Array(ciphertext)),
    });
  } finally {
    bytes.fill(0);
  }
}

export async function decryptSolanaReview({
  archive,
  workerPin,
  verifyHardware,
  passphrase,
}) {
  try {
    const data = fields(archive, ["version", "salt", "iv", "ciphertext"]);
    if (data.version !== encryptedReviewVersion) throw Error(fail);
    const salt = decode(data.salt, 16);
    const iv = decode(data.iv, 12);
    const ciphertext = decode(data.ciphertext, 17, max + 16);
    const key = await derive(passphrase, salt, "decrypt");
    const clear = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: context, tagLength: 128 },
        key,
        ciphertext,
      ),
    );
    try {
      const review = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(clear),
      );
      await authenticate(review, workerPin, verifyHardware);
      return Object.freeze(review);
    } finally {
      clear.fill(0);
    }
  } catch {
    throw Error(fail);
  }
}
