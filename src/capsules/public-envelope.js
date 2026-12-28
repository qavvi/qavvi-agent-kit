import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fields } from "./wire.js";

const version = "qavvi-public-payment-bundle-v1";
const limits = {
  record: 5 * 1024 * 1024,
  audit: 64 * 1024,
  collateral: 512 * 1024,
};
const invalid = "Invalid public payment bundle.";
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const tag = Object.getOwnPropertyDescriptor(typedArray, Symbol.toStringTag).get;
const size = Object.getOwnPropertyDescriptor(typedArray, "byteLength").get;
const buffer = Object.getOwnPropertyDescriptor(typedArray, "buffer").get;
const bufferSize = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "byteLength").get;

// Snapshot the actual byte view once, including offsets in pooled buffers.
// Never consult caller-supplied length getters, iterators or slice methods.
export function copyEvidence(input, max) {
  if (tag.call(input) !== "Uint8Array") throw Error(invalid);
  const length = size.call(input);
  const prototype = Object.getPrototypeOf(input);
  if (
    !Number.isSafeInteger(max) || length < 1 || length > max ||
    (prototype !== Uint8Array.prototype && prototype !== globalThis.Buffer?.prototype) ||
    ["length", "byteLength", "byteOffset", "buffer"].some((key) => Object.hasOwn(input, key))
  ) throw Error(invalid);
  // Check the backing store's actual brand to reject shared memory.
  bufferSize.call(buffer.call(input));
  return new Uint8Array(input);
}

function encode(input, max) {
  const bytes = copyEvidence(input, max);
  let raw = "";
  for (let offset = 0; offset < bytes.length; offset += 8192)
    raw += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  return btoa(raw);
}

export function encodeEnvelope(options) {
  const { record, audit, collateral } = fields(options, Object.keys(limits));
  return Object.freeze({
    version,
    record: encode(record, limits.record),
    audit: encode(audit, limits.audit),
    collateral: encode(collateral, limits.collateral),
  });
}

function decode(text, max) {
  if (!text.length || text.length % 4) throw Error(invalid);
  const raw = atob(text);
  if (raw.length > max || btoa(raw) !== text) throw Error(invalid);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

// Read only the compact encoding produced by the checkpoint writer. Scanning
// literal delimiters keeps even a deeply nested or duplicate input bounded.
export function decodeEnvelope(input, expectedSha256) {
  try {
    if (typeof expectedSha256 !== "string" || !/^[a-f0-9]{64}$/.test(expectedSha256))
      throw Error(invalid);
    const bytes = copyEvidence(input, 8 * 1024 * 1024);
    if (bytesToHex(sha256(bytes)) !== expectedSha256) throw Error(invalid);
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    const prefix = `{"version":"${version}"`;
    if (!text.startsWith(prefix)) throw Error(invalid);
    let offset = prefix.length;
    function read(name) {
      const max = limits[name];
      const marker = `,"${name}":"`;
      if (!text.startsWith(marker, offset)) throw Error(invalid);
      offset += marker.length;
      const end = text.indexOf('"', offset);
      if (end < 0 || end - offset > 4 * Math.ceil(max / 3)) throw Error(invalid);
      const value = decode(text.slice(offset, end), max);
      offset = end + 1;
      return value;
    }
    const result = { record: read("record"), audit: read("audit"), collateral: read("collateral") };
    const suffix = text.slice(offset);
    if (suffix !== "}" && suffix !== "}\n") throw Error(invalid);
    return result;
  } catch {
    throw Error(invalid);
  }
}
