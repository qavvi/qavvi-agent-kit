import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { address, amount, fields, pda } from "./wire.js";

const voteProgram = "Vote111111111111111111111111111111111111111";
const registrationSeed = new TextEncoder().encode(
  "pq_finalization_vote_pubkey",
);
const domain = new TextEncoder().encode("qavvi.simd-0772.epoch.v1\0");
const keyBytes = 1312;
const maxValidators = 4096;

function check(ok, message) {
  if (!ok) throw Error(message);
}

export function deriveFinalityRegistration(voteAccount) {
  return pda(
    [bs58.decode(address(voteAccount)), registrationSeed],
    voteProgram,
  );
}

function registrationKey(data, tag, exactLength) {
  const size = 4 + keyBytes;
  check(
    data instanceof Uint8Array &&
      (exactLength ? data.length === size : data.length >= size),
    "Invalid finality registration length.",
  );
  const bytes = new Uint8Array(data.buffer, data.byteOffset, size).slice();
  check(
    new DataView(bytes.buffer).getUint32(0, true) === tag,
    "Invalid finality registration discriminant.",
  );
  return bytes.slice(4);
}

// Account contents are meaningful only if the caller authenticates the source
// and applies the draft's epoch schedule. A current RPC response is insufficient.
export function parseFinalityRegistration(input) {
  const row = fields(input, ["voteAccount", "address", "owner", "data"]);
  check(row.owner === voteProgram, "Expected a Vote Program registration.");
  check(
    row.address === deriveFinalityRegistration(row.voteAccount),
    "Unexpected finality registration PDA.",
  );
  return registrationKey(row.data, 0x31465150, true); // PQF1
}

export function decodeFinalityRegistrationInstruction(data) {
  // The draft Vote Program ignores trailing instruction bytes. PDA data is exact.
  return registrationKey(data, 21, false);
}

function u64(value) {
  return value === "0" ? 0n : amount(value);
}

function le64(value) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, value, true);
  return bytes;
}

function compareAccounts(a, b) {
  for (let i = 0; i < 32; i++) {
    const diff = a.account[i] - b.account[i];
    if (diff) return diff;
  }
  return 0;
}

// Compute the digest and build the lookup from the same defensive copies.
// The records must include all admitted stake, even validators that never vote.
function snapshot(input) {
  const { genesisHash, epoch, firstSlot, lastSlot, validators } = fields(
    input,
    ["genesisHash", "epoch", "firstSlot", "lastSlot", "validators"],
  );
  const start = u64(firstSlot);
  const end = u64(lastSlot);
  check(start <= end, "Invalid finality epoch slot range.");
  const length = Array.isArray(validators) ? validators.length : 0;
  check(
    Number.isInteger(length) && length > 0 && length <= maxValidators,
    "Expected 1 to 4096 admitted validators.",
  );
  const count = new Uint8Array(4);
  new DataView(count.buffer).setUint32(0, length, true);
  const hash = sha256
    .create()
    .update(domain)
    .update(bs58.decode(address(genesisHash)))
    .update(le64(u64(epoch)))
    .update(le64(start))
    .update(le64(end))
    .update(count);

  let totalStake = 0n;
  const entries = [];
  const keys = new Set();
  const admitted = new Map();
  for (let i = 0; i < length; i++) {
    const item = Object.getOwnPropertyDescriptor(validators, i);
    const row = fields(item?.value, ["voteAccount", "stake", "publicKey"]);
    const account = bs58.decode(address(row.voteAccount));
    check(!admitted.has(row.voteAccount), "Duplicate finality vote account.");
    check(
      row.publicKey instanceof Uint8Array && row.publicKey.length === keyBytes,
      "Expected a 1312-byte ML-DSA-44 public key.",
    );
    const publicKey = new Uint8Array(row.publicKey);
    const stake = u64(row.stake);
    // The signed message omits the vote address. Reject ambiguous attribution
    // across accounts as a conservative SDK restriction on trusted records.
    const id = bytesToHex(sha256(publicKey));
    check(!keys.has(id), "Duplicate finality key across vote accounts.");
    keys.add(id);
    entries.push({ account, stake, publicKey });
    admitted.set(row.voteAccount, { stake, publicKey });
    totalStake += stake;
  }
  check(totalStake > 0n, "Admitted stake must be positive.");
  for (const entry of entries.sort(compareAccounts)) {
    hash
      .update(entry.account)
      .update(le64(entry.stake))
      .update(entry.publicKey);
  }
  return {
    digest: bytesToHex(hash.digest()),
    record: {
      genesisHash,
      epoch,
      firstSlot,
      lastSlot,
      validators: admitted,
      totalStake,
    },
  };
}

// This is a Qavvi commitment to an externally authenticated snapshot. Solana
// does not sign this digest. Never accept a pin from an untrusted proof.
export function finalityEpochDigest(record) {
  return snapshot(record).digest;
}

export function authenticateFinalityEpoch(record, expectedDigest) {
  check(
    typeof expectedDigest === "string" && /^[0-9a-f]{64}$/.test(expectedDigest),
    "Expected an independently trusted finality epoch digest.",
  );
  const result = snapshot(record);
  check(result.digest === expectedDigest, "Finality epoch digest mismatch.");
  return result.record;
}
