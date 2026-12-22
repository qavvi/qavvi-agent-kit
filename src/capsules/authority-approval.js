// Detached approvals for a particular release lock. Only public material is
// accepted. Verifying the approval does not inspect any current chain state.
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { parseAuthorityLock } from "./authority-lock.js";
import { authorityMainnet, authorityDevnet } from "./authorities.js";
import { fields } from "./wire.js";

export const maxAuthorityApprovalBytes = 65536;
export const maxAuthorityPolicyBytes = 32768;
export const maxAuthorityApprovers = 10;
const utf8 = new TextEncoder();
const format = "qavvi.authority-approval.v1";
const algorithm = "ML-DSA-65";
const purpose = "approve-solana-authority-lock";
const lifetime = 31 * 86400;
const pins = ["sha256", "genesisHash", "applicationId"];
const names = [...pins, "sequence", "issuedAt", "expiresAt"];
const policyNames = [...pins, "publicKeys", "threshold", "minSequence"];

function check(ok, message = "Invalid authority approval.") {
  if (!ok) throw Error(message);
}

function positive(n) {
  return Number.isSafeInteger(n) && n > 0;
}
function seconds(n) {
  return positive(n) && n <= 253402300799;
}

function validHash(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function checkApplication(applicationId) {
  check(
    typeof applicationId === "string" &&
      applicationId.length <= 96 &&
      /^[a-z0-9]+(?:[._/-][a-z0-9]+)*$/.test(applicationId),
    "Invalid application identifier.",
  );
}

function statement(lockText, metadata) {
  // fields() rejects accessors and returns properties in the protocol order.
  const value = fields(metadata, names);
  const { applicationId, sequence, issuedAt, expiresAt } = value;
  checkApplication(applicationId);
  check(positive(sequence), "Invalid approval sequence.");
  check(
    seconds(issuedAt) &&
      seconds(expiresAt) &&
      issuedAt < expiresAt &&
      expiresAt - issuedAt <= lifetime,
    "Invalid approval time window.",
  );
  check(
    typeof value.genesisHash === "string",
    "Explicit Solana genesis required.",
  );
  const lock = parseAuthorityLock(lockText, value);
  // createAuthorityLock emits sorted fields. Preserve account order exactly.
  for (const entry of lock.entries) {
    const keys = Object.keys(entry.fields);
    check(
      Object.keys(entry)[0] === "address" &&
        keys.every((key, i) => i === 0 || key > keys[i - 1]),
      "Use the canonical authority lock.",
    );
  }
  return { format, algorithm, purpose, ...value };
}

function message(value) {
  return utf8.encode(JSON.stringify(value) + "\n");
}

function serialize(value, signatures) {
  return JSON.stringify({ statement: value, signatures }, null, 2) + "\n";
}

function items(values) {
  check(
    Array.isArray(values) &&
      values.length > 0 &&
      values.length <= maxAuthorityApprovers &&
      Reflect.ownKeys(values).length === values.length + 1,
    "Supply one to ten approvers.",
  );
  return Array.from({ length: values.length }, (_, i) => {
    const descriptor = Object.getOwnPropertyDescriptor(values, i);
    check(descriptor?.enumerable && Object.hasOwn(descriptor, "value"));
    return descriptor.value;
  });
}

function decode(encoded, size) {
  const bad = "Invalid ML-DSA-65 public key or signature encoding.";
  check(
    typeof encoded === "string" && encoded.length === 4 * Math.ceil(size / 3),
    bad,
  );
  let raw;
  try {
    raw = atob(encoded);
  } catch {
    throw Error(bad);
  }
  check(raw.length === size && btoa(raw) === encoded, bad);
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

function addKey(keys, encoded) {
  const publicKey = decode(encoded, ml_dsa65.lengths.publicKey);
  const keyId = bytesToHex(sha256(publicKey));
  check(!keys.has(keyId), "Duplicate approval key.");
  keys.set(keyId, publicKey);
  return keyId;
}

// Check every supplied signature, including those above threshold. Resolve one
// configured key per signer. Never search a list until a signature succeeds.
function verifyAll(value, records, keys) {
  const bytes = message(value);
  const seen = new Set();
  const pending = records.map(({ keyId, signatureBase64 }, i) => {
    check(keys.has(keyId), "Untrusted authority approver.");
    check(
      i === 0 || records[i - 1].keyId < keyId,
      "Duplicate or unordered approver.",
    );
    check(!seen.has(signatureBase64), "Duplicate approval signature.");
    seen.add(signatureBase64);
    return {
      publicKey: keys.get(keyId),
      signature: decode(signatureBase64, ml_dsa65.lengths.signature),
    };
  });
  for (const { publicKey, signature } of pending)
    check(
      ml_dsa65.verify(signature, bytes, publicKey),
      "Invalid authority approval signature.",
    );
}

export function authorityApprovalBytes(lockText, metadata) {
  return message(statement(lockText, metadata));
}

export function assembleAuthorityApproval(lockText, metadata, signatures) {
  const value = statement(lockText, metadata);
  const keys = new Map();
  const records = items(signatures)
    .map((entry) => {
      const { publicKeyBase64, signatureBase64 } = fields(entry, [
        "publicKeyBase64",
        "signatureBase64",
      ]);
      return { keyId: addKey(keys, publicKeyBase64), signatureBase64 };
    })
    .sort((a, b) => (a.keyId < b.keyId ? -1 : 1));
  verifyAll(value, records, keys);
  return serialize(value, records);
}

function parse(text) {
  check(
    typeof text === "string" &&
      text.length > 0 &&
      text.length <= maxAuthorityApprovalBytes &&
      utf8.encode(text).length <= maxAuthorityApprovalBytes,
    "Invalid authority approval size.",
  );
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw Error("Invalid authority approval JSON.");
  }
  const { statement, signatures } = fields(raw, ["statement", "signatures"]);
  const parsed = fields(statement, [
    "format",
    "algorithm",
    "purpose",
    ...names,
  ]);
  check(
    parsed.format === format &&
      parsed.algorithm === algorithm &&
      parsed.purpose === purpose,
    "Unsupported authority approval.",
  );
  const records = items(signatures).map((entry) => {
    const row = fields(entry, ["keyId", "signatureBase64"]);
    check(validHash(row.keyId) && typeof row.signatureBase64 === "string");
    return row;
  });
  return { parsed, records };
}

function configuration(policy, allowClock) {
  check(
    policy && typeof policy === "object",
    "Supply a trusted approval policy.",
  );
  const configured = fields(
    policy,
    allowClock && Object.hasOwn(policy, "now")
      ? [...policyNames, "now"]
      : policyNames,
  );
  const { threshold, minSequence, genesisHash } = configured;
  checkApplication(configured.applicationId);
  configured.publicKeys = Object.freeze(items(configured.publicKeys));
  check(
    validHash(configured.sha256) &&
      (genesisHash === authorityMainnet || genesisHash === authorityDevnet) &&
      positive(threshold) &&
      threshold <= configured.publicKeys.length &&
      positive(minSequence) &&
      (!Object.hasOwn(configured, "now") || seconds(configured.now)),
    "Invalid approval policy.",
  );
  const keys = new Map();
  for (const publicKey of configured.publicKeys) addKey(keys, publicKey);
  return { configured: Object.freeze(configured), keys };
}

// Hash the exact policy before parsing it. The lock has its own pin inside
// the policy. A file may never supply the verifier's clock, even if pinned.
export function parseAuthorityApprovalPolicy(text, options) {
  const pin = fields(options, ["sha256", "genesisHash"]);
  check(
    typeof text === "string" &&
      text.length > 0 &&
      text.length <= maxAuthorityPolicyBytes,
    "Invalid approval policy size.",
  );
  const bytes = utf8.encode(text);
  check(
    bytes.length <= maxAuthorityPolicyBytes &&
      validHash(pin.sha256) &&
      bytesToHex(sha256(bytes)) === pin.sha256,
    "Approval policy checksum mismatch.",
  );
  let raw;
  try {
    raw = JSON.parse(text);
  } catch {
    throw Error("Invalid approval policy JSON.");
  }
  const { configured } = configuration(raw, false);
  check(
    configured.genesisHash === pin.genesisHash,
    "Unexpected policy network.",
  );
  check(
    JSON.stringify(configured, null, 2) + "\n" === text,
    "Use the canonical approval policy.",
  );
  return configured;
}

export function verifyAuthorityApproval(lockText, approvalText, policy) {
  const { configured, keys } = configuration(policy, true);
  const {
    publicKeys,
    threshold,
    minSequence,
    now = Math.floor(Date.now() / 1000),
  } = configured;
  const { parsed, records } = parse(approvalText);
  check(
    records.length >= threshold && records.length <= publicKeys.length,
    "Approval count outside policy.",
  );
  check(
    pins.every((name) => parsed[name] === configured[name]),
    "Approval does not match the configured lock, network or application.",
  );
  const metadata = Object.fromEntries(
    names.map((name) => [name, parsed[name]]),
  );
  const value = statement(lockText, metadata);
  check(
    serialize(value, records) === approvalText,
    "Use the canonical detached approval.",
  );
  check(value.sequence >= minSequence, "Stale authority approval sequence.");
  check(
    value.issuedAt <= now && now < value.expiresAt,
    "Authority approval is outside its time window.",
  );
  verifyAll(value, records, keys);
  return {
    verified: true,
    algorithm,
    purpose,
    ...metadata,
    threshold,
    signers: records.map((entry) => entry.keyId),
    consensusVerified: false,
  };
}
