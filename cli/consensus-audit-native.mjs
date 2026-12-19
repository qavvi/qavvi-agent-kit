// Independent, offline implementation of Qavvi's direct-certificate profile.
// No SDK or Noble imports. External pins authenticate epoch data. Neither the
// genesis identity nor the activation schedule is established by the bundle.
import crypto from "node:crypto";
import bs58 from "bs58";

const revision = "2d40958ce17c733d52a230d374ba1961734c3844";
const context = Buffer.from("ALPENGLOW_PQF", "ascii");
const domain = Buffer.from("qavvi.simd-0772.epoch.v1\0", "ascii");
// DER SubjectPublicKeyInfo prefix for id-ml-dsa-44, OID 2.16.840.1.101.3.4.3.17.
// The remaining 1312 bytes are the public key from the authenticated epoch.
const spki = Buffer.from("30820532300b06096086480165030403110382052100", "hex");
const u64Max = (1n << 64n) - 1n;
const limit = 65536;

function check(ok, reason = "Invalid consensus evidence.") {
  if (!ok) throw Error(reason);
}

function unsupported() {
  throw Object.assign(
    Error(
      "Native audit requires Node.js 24.8 or newer with OpenSSL ML-DSA-44 context support.",
    ),
    { code: "QAVVI_AUDIT_RUNTIME" },
  );
}

function fields(value, names) {
  check(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === names.length,
  );
  for (const name of names) {
    const field = Object.getOwnPropertyDescriptor(value, name);
    check(field?.enumerable && Object.hasOwn(field, "value"));
  }
}

function list(values, min, max) {
  check(
    Array.isArray(values) &&
      Object.getPrototypeOf(values) === Array.prototype &&
      !Object.hasOwn(values, Symbol.iterator) &&
      values.length >= min &&
      values.length <= max,
  );
  for (let i = 0; i < values.length; i++) {
    check(Object.getOwnPropertyDescriptor(values, i)?.value !== undefined);
  }
  return values;
}

function u64(s) {
  check(
    typeof s === "string" &&
      /^(0|[1-9][0-9]{0,19})$/.test(s) &&
      BigInt(s) <= u64Max,
  );
  return BigInt(s);
}

function address(s) {
  check(typeof s === "string" && s.length >= 32 && s.length <= 44);
  const bytes = bs58.decodeUnsafe(s);
  check(
    bytes?.length === 32 && bytes.some(Boolean) && bs58.encode(bytes) === s,
  );
  return Buffer.from(bytes);
}

function decode(s, lengths) {
  check(
    typeof s === "string" &&
      lengths.some((n) => s.length === 4 * Math.ceil(n / 3)),
  );
  const bytes = Buffer.from(s, "base64");
  check(
    lengths.includes(bytes.length) && bytes.toString("base64") === s,
    "Invalid base64 payload.",
  );
  return bytes;
}

// Reconstruct the pinned epoch commitment using raw account byte order and
// little-endian integer fields. The denominator includes every admitted row.
function authenticate(row, genesis, pin) {
  const first = u64(row.firstSlot);
  const last = u64(row.lastSlot);
  check(
    first <= last && row.genesisHash === genesis,
    "Invalid epoch bounds or network.",
  );
  const header = Buffer.alloc(60);
  address(genesis).copy(header);
  header.writeBigUInt64LE(u64(row.epoch), 32);
  header.writeBigUInt64LE(first, 40);
  header.writeBigUInt64LE(last, 48);
  header.writeUInt32LE(row.validators.length, 56);
  const hash = crypto.createHash("sha256").update(domain).update(header);
  const accounts = new Map();
  const keys = new Set();
  let total = 0n;
  for (const entry of row.validators) {
    fields(entry, ["voteAccount", "stake", "publicKey"]);
    const account = address(entry.voteAccount);
    const key = decode(entry.publicKey, [1312]);
    const stake = u64(entry.stake);
    check(
      !accounts.has(entry.voteAccount) && !keys.has(entry.publicKey),
      "Duplicate admitted vote account or key.",
    );
    keys.add(entry.publicKey);
    accounts.set(entry.voteAccount, { account, stake, key });
    total += stake;
  }
  check(total > 0n, "No admitted stake.");
  const sorted = [...accounts.values()].sort((a, b) =>
    Buffer.compare(a.account, b.account),
  );
  for (const { account, stake, key } of sorted) {
    const weight = Buffer.alloc(8);
    weight.writeBigUInt64LE(stake);
    hash.update(account).update(weight).update(key);
  }
  check(hash.digest("hex") === pin, "Epoch commitment mismatch.");
  return { first, last, total, accounts };
}

function loadEpochs(rows, trust) {
  fields(trust, [
    "genesisHash",
    "activationSlot",
    "activationEpoch",
    "epochDigests",
    "shredVersion",
  ]);
  const activation = u64(trust.activationSlot);
  const start = u64(trust.activationEpoch);
  const pins = list(trust.epochDigests, 2, limit);
  check(
    Number.isInteger(trust.shredVersion) &&
      trust.shredVersion >= 0 &&
      trust.shredVersion <= 65535 &&
      start + BigInt(pins.length - 1) <= u64Max,
  );
  for (const pin of pins)
    check(typeof pin === "string" && /^[a-f0-9]{64}$/.test(pin));
  const epochs = [];
  let admitted = 0;
  for (const row of list(rows, 2, pins.length)) {
    fields(row, [
      "genesisHash",
      "epoch",
      "firstSlot",
      "lastSlot",
      "validators",
    ]);
    const i = epochs.length;
    check(
      u64(row.epoch) === start + BigInt(i),
      "Expected consecutive epochs from activation.",
    );
    admitted += list(row.validators, 1, 4096).length;
    check(admitted <= limit, "Too many admitted validators.");
    const record = authenticate(row, trust.genesisHash, pins[i]);
    check(
      i === 0
        ? record.first <= activation && activation <= record.last
        : record.first === epochs[i - 1].last + 1n,
      "Noncontiguous epoch slots.",
    );
    epochs.push(record);
  }
  return { epochs, activation, start };
}

function verifyVote(keyBytes, message, signature) {
  let valid;
  try {
    const key = crypto.createPublicKey({
      format: "der",
      type: "spki",
      key: Buffer.concat([spki, keyBytes]),
    });
    if (key.asymmetricKeyType !== "ml-dsa-44") unsupported();
    valid = crypto.verify(null, message, { key, context }, signature);
  } catch {
    unsupported();
  }
  check(valid === true, "OpenSSL rejected a finalization vote.");
}

// Decode each datagram against a single reconstructed 40-byte target, then
// assemble three distinct pieces per account. Arrival order has no weight.
function certificate(proof, current, next, shredVersion) {
  const { epoch, slot, blockId, chunks } = proof;
  const message = Buffer.alloc(40);
  message.writeBigUInt64LE(u64(slot));
  address(blockId).copy(message, 8);
  const groups = new Map();
  for (const chunk of chunks) {
    const wire = decode(chunk, [1156, 336]);
    const part = wire[1];
    check(
      wire[0] === 2 &&
        part <= 2 &&
        wire.readUInt16LE(2) === shredVersion &&
        wire.length === (part === 2 ? 336 : 1156) &&
        wire.subarray(4, 44).equals(message),
      "Invalid datagram framing or vote target.",
    );
    const account = bs58.encode(wire.subarray(44, 76));
    check(current.accounts.has(account), "Unknown vote account.");
    const parts = groups.get(account) ?? [null, null, null];
    check(parts[part] === null, "Repeated vote fragment.");
    parts[part] = wire.subarray(76);
    groups.set(account, parts);
  }
  let countedAccounts = 0;
  let signed = 0n;
  let carried = 0n;
  for (const [account, parts] of groups) {
    check(parts.every(Boolean), "Incomplete vote.");
    const voter = current.accounts.get(account);
    verifyVote(voter.key, message, Buffer.concat(parts));
    // A vote authenticates with the block epoch key, even after rotation.
    const successor = next.accounts.get(account);
    if (successor) {
      countedAccounts++;
      signed += voter.stake;
      carried += successor.stake;
    }
  }
  function threshold(weight, total) {
    check(weight >= (3n * total + 4n) / 5n, "Insufficient common stake.");
    return { signed: String(weight), total: String(total), met: true };
  }
  return {
    slot,
    blockId,
    epoch,
    countedAccounts,
    current: threshold(signed, current.total),
    next: threshold(carried, next.total),
    directProofVerified: true,
  };
}

export function verifyConsensusNative(bundle, trust, target) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 24 || (major === 24 && minor < 8)) unsupported();
  fields(target, ["slot", "blockId"]);
  u64(target.slot);
  address(target.blockId);
  fields(bundle, ["revision", "epochs", "proofs"]);
  check(bundle.revision === revision, "Unexpected draft revision.");
  const { epochs, activation, start } = loadEpochs(bundle.epochs, trust);
  const highest = [];
  const slots = new Set();
  const trace = [];
  let accepted,
    firstMissing = 0,
    chunks = 0;
  for (const proof of list(bundle.proofs, 1, limit)) {
    fields(proof, ["epoch", "slot", "blockId", "chunks"]);
    const id = u64(proof.epoch) - start;
    check(
      id >= 0n && id + 1n < epochs.length,
      "Both epoch records are required.",
    );
    const index = Number(id);
    const current = epochs[index];
    const slot = u64(proof.slot);
    check(
      !slots.has(proof.slot) &&
        slot >= activation &&
        slot >= current.first &&
        slot <= current.last,
      "Duplicate or out-of-range proof slot.",
    );
    slots.add(proof.slot);
    const count = list(proof.chunks, 3, 3 * current.accounts.size).length;
    chunks += count;
    check(count % 3 === 0 && chunks <= 3 * limit, "Invalid datagram count.");
    const cert = certificate(
      proof,
      current,
      epochs[index + 1],
      trust.shredVersion,
    );
    if (cert.slot === target.slot && cert.blockId === target.blockId)
      accepted = cert;
    if (highest[index] === undefined || highest[index] < slot)
      highest[index] = slot;
    while (highest[firstMissing] !== undefined) firstMissing++;
    trace.push({
      epoch: cert.epoch,
      slot: cert.slot,
      current: cert.current,
      next: cert.next,
      missingEpoch:
        firstMissing < highest.length
          ? String(start + BigInt(firstMissing))
          : null,
      lastVerifiedSlot: firstMissing ? String(highest[firstMissing - 1]) : null,
    });
  }
  check(
    accepted && BigInt(accepted.epoch) < start + BigInt(firstMissing),
    "Missing target certificate or earlier epoch proof.",
  );
  return {
    result: {
      slot: target.slot,
      blockId: target.blockId,
      genesisHash: trust.genesisHash,
      revision,
      draft: true,
      scope: "block-only",
      kind: "direct",
      certificate: accepted,
      parentLinks: 0,
      transactionInclusionVerified: false,
    },
    trace,
  };
}
