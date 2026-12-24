// SIMD-0772 v2 QUIC datagrams. The transport authenticates a validator
// identity for each datagram. The 44-byte header has no vote-account field.
import bs58 from "bs58";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { address, fields } from "./wire.js";
import { authenticateFinalityEpoch } from "./finality-stake.js";
import { verifyFinalityVote } from "./finality-wire.js";
import {
  binary,
  block,
  createFinalityEngine,
  loadEpochs,
} from "./finality-core.js";

export const votePeerRevision = "22a89cbdb526db9f08ec05e5cc3f813ade5e5568";
const domain = new TextEncoder().encode("qavvi.simd-0772.peer-rank.v1\0");
const limit = 4096;
const offsets = [0, 1080, 2160, 2420];

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function entry(list, index) {
  return Object.getOwnPropertyDescriptor(list, index)?.value;
}

function checkShred(n) {
  check(Number.isInteger(n) && n >= 0 && n <= 65535, "Invalid shred version.");
}

function ranks(epochDigest, rankMap) {
  check(
    typeof epochDigest === "string" && /^[0-9a-f]{64}$/.test(epochDigest),
    "Invalid epoch pin.",
  );
  check(
    Array.isArray(rankMap) && rankMap.length >= 1 && rankMap.length <= limit,
    "Expected 1 to 4096 rank entries.",
  );
  const byIdentity = new Map();
  const accounts = new Set();
  for (let i = 0; i < rankMap.length; i++) {
    const { identity, voteAccount } = fields(entry(rankMap, i), [
      "identity",
      "voteAccount",
    ]);
    check(
      !byIdentity.has(identity) && !accounts.has(voteAccount),
      "Ambiguous peer rank map.",
    );
    byIdentity.set(address(identity), address(voteAccount));
    accounts.add(voteAccount);
  }
  // Local pin over canonical base58 identity order, independent of input order.
  const hash = sha256.create().update(domain).update(hexToBytes(epochDigest));
  for (const identity of [...byIdentity.keys()].sort())
    hash
      .update(bs58.decode(identity))
      .update(bs58.decode(byIdentity.get(identity)));
  return { byIdentity, digest: bytesToHex(hash.digest()) };
}

// Compute on independently authenticated rank data, never on a peer's claim.
export function peerRankDigest(epochDigest, rankMap) {
  return ranks(epochDigest, rankMap).digest;
}

function source(input) {
  const s = fields(input, [
    "record",
    "epochDigest",
    "rankMap",
    "rankDigest",
    "shredVersion",
  ]);
  checkShred(s.shredVersion);
  return s;
}

function bind(s, record) {
  const { byIdentity, digest } = ranks(s.epochDigest, s.rankMap);
  check(digest === s.rankDigest, "Peer rank digest mismatch.");
  check(
    byIdentity.size === record.validators.size &&
      [...byIdentity.values()].every((a) => record.validators.has(a)),
    "Expected one peer per admitted vote account.",
  );
  return {
    record,
    byIdentity,
    first: BigInt(record.firstSlot),
    last: BigInt(record.lastSlot),
  };
}

export function decodePeerVoteChunk(bytes, shredVersion) {
  checkShred(shredVersion);
  check(
    bytes instanceof Uint8Array &&
      (bytes.length === 1124 || bytes.length === 304),
    "Invalid peer vote datagram length.",
  );
  const data = new Uint8Array(bytes);
  const view = new DataView(data.buffer);
  const index = data[1];
  check(
    data[0] === 2 &&
      index <= 2 &&
      view.getUint16(2, true) === shredVersion &&
      data.length === 44 + offsets[index + 1] - offsets[index],
    "Invalid peer vote header or size.",
  );
  return {
    version: 2,
    chunkIndex: index,
    shredVersion,
    slot: view.getBigUint64(4, true).toString(),
    blockId: address(bs58.encode(data.subarray(12, 44))),
    signatureChunk: data.subarray(44),
  };
}

const drop = (reason) => ({ status: "dropped", reason });

// Shared streaming and strict batch assembly. The caller-supplied accept
// callback must authenticate the complete signature before returning.
function assemble(epochs, shredVersion, maxPending, accept) {
  check(
    Number.isInteger(maxPending) && maxPending >= 1 && maxPending <= limit,
    "Invalid pending vote limit.",
  );
  const pending = new Map();
  const completed = new Set();
  return Object.freeze({
    get pending() {
      return pending.size;
    },
    clear() {
      pending.clear();
      completed.clear();
    },
    push(identity, bytes) {
      let chunk;
      try {
        chunk = decodePeerVoteChunk(bytes, shredVersion);
      } catch {
        return drop("invalid");
      }
      const { slot, blockId, chunkIndex, signatureChunk } = chunk;
      const n = BigInt(slot);
      const epoch = epochs.find((e) => n >= e.first && n <= e.last);
      if (!epoch) return drop("wrong-epoch");
      const voteAccount = epoch.byIdentity.get(identity);
      if (!voteAccount) return drop("unknown-peer");
      const id = slot + ":" + blockId + ":" + voteAccount;
      if (completed.has(id)) return drop("duplicate");
      let parts = pending.get(id);
      let evicted = false;
      if (!parts) {
        if (pending.size === maxPending)
          evicted = pending.delete(pending.keys().next().value);
        parts = [null, null, null];
        pending.set(id, parts);
      }
      const prior = parts[chunkIndex];
      if (prior) {
        if (prior.every((b, i) => b === signatureChunk[i]))
          return drop("duplicate");
        pending.delete(id);
        return drop("conflict");
      }
      parts[chunkIndex] = signatureChunk;
      if (parts.includes(null)) return { status: "pending", evicted };
      pending.delete(id);
      const signature = new Uint8Array(2420);
      parts.forEach((part, i) => signature.set(part, offsets[i]));
      const vote = { slot, blockId, voteAccount, signature };
      if (!accept(vote, epoch.record)) return drop("signature");
      // Bounded replay suppression only. The tally also enforces uniqueness.
      if (completed.size === maxPending)
        completed.delete(completed.keys().next().value);
      completed.add(id);
      return { status: "complete", epoch: epoch.record.epoch, vote };
    },
  });
}

export function createPeerVoteCollector(input, maxPending = limit) {
  const sources = Array.isArray(input) ? input : [input];
  check(
    sources.length >= 1 && sources.length <= 64,
    "Expected 1 to 64 pinned peer epochs.",
  );
  const epochs = [];
  let total = 0;
  let shredVersion;
  for (let i = 0; i < sources.length; i++) {
    const s = source(entry(sources, i));
    const record = authenticateFinalityEpoch(s.record, s.epochDigest);
    check(
      (total += record.validators.size) <= 65536,
      "Too many peer rank entries.",
    );
    const prev = epochs[i - 1]?.record;
    check(
      !prev ||
        (prev.genesisHash === record.genesisHash &&
          s.shredVersion === shredVersion &&
          BigInt(prev.epoch) + 1n === BigInt(record.epoch) &&
          BigInt(prev.lastSlot) + 1n === BigInt(record.firstSlot)),
      "Expected consecutive epochs from one network and shred version.",
    );
    epochs.push(bind(s, record));
    shredVersion = s.shredVersion;
  }
  return assemble(epochs, shredVersion, maxPending, (vote, record) => {
    try {
      return verifyFinalityVote(
        vote,
        record.validators.get(vote.voteAccount).publicKey,
      );
    } catch {
      return false;
    }
  });
}

// A direct proof only. Slot continuity from actual activation remains the
// responsibility of the caller's long-lived verifier. Do not expose a block
// finality result or relay the legacy draft's wire revision as this revision.
export function verifyPeerVoteProof(input, proof) {
  const s = source(input);
  const { next, nextDigest, slot, blockId, packets } = fields(proof, [
    "next",
    "nextDigest",
    "slot",
    "blockId",
    "packets",
  ]);
  const { genesisHash, epoch, firstSlot } = fields(s.record, [
    "genesisHash",
    "epoch",
    "firstSlot",
    "lastSlot",
    "validators",
  ]);
  const engine = createFinalityEngine({
    genesisHash,
    shredVersion: s.shredVersion,
    activationEpoch: epoch,
    activationSlot: firstSlot,
    epochDigests: [s.epochDigest, nextDigest],
  });
  engine.verifier.addEpoch(s.record);
  engine.verifier.addEpoch(next);
  const { current, tally } = engine.votingSet({ epoch, slot, blockId });
  return tallyPackets(s, current, tally, packets, (bytes) => bytes);
}

function tallyPackets(s, current, tally, packets, decode) {
  const count = Array.isArray(packets) ? packets.length : 0;
  check(
    count > 0 && count % 3 === 0 && count <= 3 * current.validators.size,
    "Expected three packets per vote and at most one vote per admitted account.",
  );
  const collector = assemble(
    [bind(s, current)],
    s.shredVersion,
    current.validators.size,
    (vote) => {
      tally.add(vote);
      return true;
    },
  );
  for (let i = 0; i < count; i++) {
    const { identity, bytes } = fields(entry(packets, i), [
      "identity",
      "bytes",
    ]);
    const result = collector.push(identity, decode(bytes));
    if (result.status === "dropped")
      throw Error("Dropped " + result.reason + " peer vote chunk.");
    check(!result.evicted, "Too many pending peer votes.");
  }
  check(collector.pending === 0, "Incomplete peer votes.");
  return tally.summary();
}

// A portable archive contains the original peer identities and datagrams.
// Neither a claimed revision nor a rank map in the archive is a trust root.
export function replayPeerVoteBundle(bundle, trust, target) {
  const requested = block(target);
  const { revision, epochs, proofs } = fields(bundle, [
    "revision",
    "epochs",
    "proofs",
  ]);
  const {
    revision: pinned,
    rankDigests,
    ...network
  } = fields(trust, [
    "revision",
    "genesisHash",
    "shredVersion",
    "activationEpoch",
    "activationSlot",
    "epochDigests",
    "rankDigests",
  ]);
  check(
    revision === votePeerRevision && pinned === votePeerRevision,
    "Unexpected peer vote revision.",
  );
  const count = Array.isArray(proofs) ? proofs.length : 0;
  check(
    count >= 1 &&
      count <= 64 &&
      Array.isArray(rankDigests) &&
      rankDigests.length === count &&
      Array.isArray(epochs) &&
      epochs.length === count + 1 &&
      Array.isArray(network.epochDigests) &&
      network.epochDigests.length === epochs.length,
    "Expected one proof and rank pin per epoch, plus one lookahead stake record and pin.",
  );

  const engine = createFinalityEngine(network);
  const { verifier, pins } = engine;
  loadEpochs(verifier, epochs);
  const start = BigInt(network.activationEpoch);
  const seen = new Set();
  const trace = [];
  for (let i = 0; i < count; i++) {
    const { epoch, slot, blockId, rankMap, packets } = fields(
      entry(proofs, i),
      ["epoch", "slot", "blockId", "rankMap", "packets"],
    );
    check(!seen.has(epoch), "Duplicate peer proof epoch.");
    seen.add(epoch);
    // votingSet checks the epoch range, activation slot and lookahead record.
    // Index pins by that validated epoch, never by packet arrival order.
    const { current, tally } = engine.votingSet({ epoch, slot, blockId });
    const index = Number(BigInt(epoch) - start);
    const epochDigest = pins[index];
    const rankDigest = entry(rankDigests, index);
    const proof = tallyPackets(
      { epochDigest, rankMap, rankDigest, shredVersion: network.shredVersion },
      current,
      tally,
      packets,
      (bytes) => binary(bytes, [1124, 304]),
    );
    check(proof.directProofVerified, "Insufficient stake for a direct proof.");
    engine.recordProof(proof);
    const { missingEpoch, lastVerified } = verifier.status();
    trace.push(
      Object.freeze({
        epoch,
        slot,
        blockId,
        epochDigest,
        nextDigest: pins[index + 1],
        rankDigest,
        current: proof.current,
        next: proof.next,
        missingEpoch,
        lastVerifiedSlot: lastVerified?.slot ?? null,
      }),
    );
  }

  const verified = verifier.verifyBlock(requested);
  check(
    BigInt(verified.certificate.epoch) === start + BigInt(count - 1),
    "Target must be the last proved epoch.",
  );
  // The shared tally engine's legacy wire revision never describes this input.
  const result = Object.freeze({
    ...verified,
    revision: votePeerRevision,
    activationEpoch: network.activationEpoch,
    activationSlot: network.activationSlot,
    shredVersion: network.shredVersion,
    epochContinuityVerified: true,
    networkActivationVerified: false,
    transportAuthenticated: false,
  });
  return Object.freeze({ result, trace: Object.freeze(trace) });
}
