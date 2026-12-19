import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { address, fields } from "./wire.js";

// SIMD-0772 draft 2d40958. Each datagram carries one slice of one signature.
const context = new TextEncoder().encode("ALPENGLOW_PQF");
const header = 76;
const offsets = [0, 1080, 2160, 2420];
const limit = 4096;

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function checkVersion(n) {
  check(Number.isInteger(n) && n >= 0 && n <= 65535, "Invalid shred version.");
}

export function decodeFinalityChunk(bytes, shredVersion) {
  checkVersion(shredVersion);
  check(
    bytes instanceof Uint8Array &&
      (bytes.length === 1156 || bytes.length === 336),
    "Invalid finality datagram size.",
  );
  // Own the bytes even if the transport reuses a Buffer for the next read.
  const data = new Uint8Array(bytes);
  const view = new DataView(data.buffer);
  const chunkIndex = data[1];
  check(
    data[0] === 2 &&
      chunkIndex <= 2 &&
      view.getUint16(2, true) === shredVersion &&
      data.length === header + offsets[chunkIndex + 1] - offsets[chunkIndex],
    "Invalid finality chunk header or size.",
  );
  return {
    version: 2,
    chunkIndex,
    shredVersion,
    slot: view.getBigUint64(4, true).toString(),
    blockId: bs58.encode(data.subarray(12, 44)),
    voteAccount: address(bs58.encode(data.subarray(44, header))),
    signatureChunk: data.subarray(header),
  };
}

export function createFinalityCollector(shredVersion, maxPending = limit) {
  return createFilteredCollector(shredVersion, maxPending);
}

// Filter before allocating a slot in the bounded reassembly queue.
export function createFilteredCollector(shredVersion, maxPending, accept) {
  checkVersion(shredVersion);
  check(
    Number.isInteger(maxPending) && maxPending >= 1 && maxPending <= limit,
    "Invalid pending vote limit.",
  );
  const pending = new Map();
  return Object.freeze({
    get pending() {
      return pending.size;
    },
    clear() {
      pending.clear();
    },
    push(bytes) {
      let chunk;
      try {
        chunk = decodeFinalityChunk(bytes, shredVersion);
      } catch {
        return { status: "dropped", reason: "invalid" };
      }
      const { slot, blockId, voteAccount, chunkIndex, signatureChunk } = chunk;
      if (accept && !accept(chunk))
        return { status: "dropped", reason: "invalid" };
      const id = slot + ":" + blockId + ":" + voteAccount;
      let parts = pending.get(id);
      let evicted = false;
      if (!parts) {
        // FIFO by first arrival. Duplicates cannot keep a partial vote alive.
        if (pending.size === maxPending)
          evicted = pending.delete(pending.keys().next().value);
        parts = [null, null, null];
        pending.set(id, parts);
      }
      const previous = parts[chunkIndex];
      if (previous) {
        if (previous.every((byte, i) => byte === signatureChunk[i]))
          return { status: "dropped", reason: "duplicate" };
        pending.delete(id);
        return { status: "dropped", reason: "conflict" };
      }
      parts[chunkIndex] = signatureChunk;
      if (parts.includes(null)) return { status: "pending", evicted };
      pending.delete(id);
      const signature = new Uint8Array(2420);
      parts.forEach((part, i) => signature.set(part, offsets[i]));
      // Never cache a completed but unauthenticated vote as a verified signer.
      return {
        status: "complete",
        vote: { slot, blockId, voteAccount, signature },
      };
    },
  });
}

export function assembleFinalityVotes(chunks, shredVersion) {
  const count = Array.isArray(chunks) ? chunks.length : 0;
  check(
    Number.isInteger(count) &&
      count > 0 &&
      count <= 3 * limit &&
      count % 3 === 0,
    "Expected three chunks per vote for 1 to 4096 votes.",
  );
  const collector = createFinalityCollector(shredVersion);
  const votes = [];
  const seen = new Set();
  for (let i = 0; i < count; i++) {
    const result = collector.push(
      Object.getOwnPropertyDescriptor(chunks, i)?.value,
    );
    if (result.status === "dropped")
      throw Error("Dropped " + result.reason + " chunk.");
    if (result.status === "pending") {
      check(!result.evicted, "Too many pending finality votes.");
      continue;
    }
    const { vote } = result;
    check(
      !votes.length ||
        (vote.slot === votes[0].slot && vote.blockId === votes[0].blockId),
      "Mixed finality targets.",
    );
    check(!seen.has(vote.voteAccount), "Duplicate vote account.");
    seen.add(vote.voteAccount);
    votes.push(vote);
  }
  check(collector.pending === 0, "Incomplete finality votes.");
  return votes;
}

// The signature covers only LE64(slot) and the 32-byte block ID. The caller
// must bind voteAccount to its authenticated epoch-E key before counting it.
export function verifyFinalityVote(vote, publicKey) {
  const { slot, blockId, voteAccount, signature } = fields(vote, [
    "slot",
    "blockId",
    "voteAccount",
    "signature",
  ]);
  address(voteAccount);
  check(
    typeof slot === "string" &&
      /^(0|[1-9][0-9]{0,19})$/.test(slot) &&
      BigInt(slot) <= 0xffff_ffff_ffff_ffffn,
    "Invalid finality slot.",
  );
  const id =
    typeof blockId === "string" &&
    blockId.length >= 32 &&
    blockId.length <= 44 &&
    bs58.decodeUnsafe(blockId);
  check(id?.length === 32 && bs58.encode(id) === blockId, "Invalid block ID.");
  check(
    publicKey instanceof Uint8Array &&
      publicKey.length === 1312 &&
      signature instanceof Uint8Array &&
      signature.length === 2420,
    "Invalid finality key or signature size.",
  );
  const message = new Uint8Array(40);
  new DataView(message.buffer).setBigUint64(0, BigInt(slot), true);
  message.set(id, 8);
  check(
    ml_dsa44.verify(
      new Uint8Array(signature),
      message,
      new Uint8Array(publicKey),
      { context },
    ),
    "Invalid ML-DSA-44 finality signature.",
  );
  return true;
}

// Internal encoder for archiving strictly verified votes collected from the
// wire. Fixed fields ensure the exported datagrams match the accepted bytes.
export function encodeVerifiedChunks(vote, shredVersion) {
  return offsets.slice(0, 3).map((offset, index) => {
    const bytes = new Uint8Array(header + offsets[index + 1] - offset);
    bytes[0] = 2;
    bytes[1] = index;
    const view = new DataView(bytes.buffer);
    view.setUint16(2, shredVersion, true);
    view.setBigUint64(4, BigInt(vote.slot), true);
    bytes.set(bs58.decode(vote.blockId), 12);
    bytes.set(bs58.decode(vote.voteAccount), 44);
    bytes.set(vote.signature.subarray(offset, offsets[index + 1]), header);
    return btoa(String.fromCharCode(...bytes));
  });
}
