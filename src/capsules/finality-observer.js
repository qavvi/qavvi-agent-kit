// Capture and replay verified votes. No trusted counters, results or keys are
// ever restored from the saved state. All replay passes through the same tally.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fields } from "./wire.js";
import {
  SIMD_0772,
  createFinalityEngine,
  loadEpochs,
  binary,
  block,
} from "./finality-core.js";
import {
  assembleFinalityVotes,
  createFilteredCollector,
  encodeVerifiedChunks,
} from "./finality-wire.js";

const format = "qavvi.simd-0772.checkpoint.v1";
const memoryLimit = 16384;
function check(ok, message) {
  if (!ok) throw Error(message);
}

function blockKey({ slot, blockId }) {
  return slot + ":" + blockId;
}

// Binds a saved prefix without letting the checkpoint supply trust material.
// A newer authenticated set may extend this prefix on restart.
function pinDigest(pins, count) {
  return bytesToHex(
    sha256(new TextEncoder().encode(pins.slice(0, count).join(""))),
  );
}

function encodeEpoch(record) {
  return {
    ...record,
    validators: record.validators.map((row) => ({
      ...row,
      publicKey: btoa(String.fromCharCode(...row.publicKey)),
    })),
  };
}

export function createFinalityObserver(trust, epochs, saved) {
  return buildObserver(trust, epochs, saved);
}

// Internal adapter for the Node journal. A vote must be durably appended after
// verification and before its quorum is published. No storage in the browser path.
export function buildObserver(trust, epochs, saved, storage) {
  const maxVotes = storage?.maxVotes ?? memoryLimit;
  const {
    verifier,
    network,
    pins,
    running,
    eligibleEpoch,
    votingSet,
    recordProof,
    certificateAt,
  } = createFinalityEngine(trust);
  const { shredVersion, activationEpoch } = network;
  const records = [];
  loadEpochs(verifier, epochs, (record) => records.push(record));
  const blocks = new Map();
  let voteCount = 0;
  const collector = createFilteredCollector(shredVersion, 4096, (chunk) => {
    const entry = blocks.get(blockKey(chunk));
    return (
      !entry?.complete &&
      !entry?.votes.has(chunk.voteAccount) &&
      eligibleEpoch(chunk.slot, chunk.voteAccount) !== undefined
    );
  });

  function accept(vote) {
    const epoch = eligibleEpoch(vote.slot, vote.voteAccount);
    if (epoch === undefined) return "dropped";
    const key = blockKey(vote);
    let entry = blocks.get(key);
    if (entry?.complete || entry?.votes.has(vote.voteAccount)) return "dropped";
    const target = { epoch, slot: vote.slot, blockId: vote.blockId };
    // A partial or unauthenticated packet must not allocate a persistent block.
    try {
      entry ??= {
        target,
        tally: votingSet(target).tally,
        votes: new Map(),
        complete: false,
      };
      entry.tally.add(vote);
    } catch {
      return "dropped";
    }
    const reference = storage ? storage.retain(vote, epoch) : vote;
    entry.votes.set(vote.voteAccount, reference);
    blocks.set(key, entry);
    voteCount++;
    const summary = entry.tally.summary();
    if (!summary.directProofVerified) return "counted";
    // Conflicting direct proofs throw and halt the entire shared verifier.
    // Keep the conflicting signed evidence available for forensic export.
    entry.complete = true;
    recordProof(summary);
    return "quorum";
  }

  function push(bytes) {
    running();
    check(
      voteCount < maxVotes,
      "Finality observer capacity reached. Archive the capture.",
    );
    const result = collector.push(bytes);
    return result.status === "complete" ? accept(result.vote) : result.status;
  }

  function status() {
    return Object.freeze({
      ...verifier.status(),
      blockCount: blocks.size,
      voteCount,
      pendingVotes: collector.pending,
    });
  }
  function proof(entry) {
    const chunks = [];
    for (const reference of entry.votes.values())
      chunks.push(
        ...(storage
          ? storage.chunks(reference)
          : encodeVerifiedChunks(reference, shredVersion)),
      );
    return { ...entry.target, chunks };
  }

  function checkpoint() {
    return {
      format,
      revision: SIMD_0772.revision,
      ...network,
      epochCount: records.length,
      pinDigest: pinDigest(pins, records.length),
      proofs: Array.from(blocks.values(), proof),
    };
  }

  function restore(input) {
    const state = fields(input, [
      "format",
      "revision",
      ...Object.keys(network),
      "epochCount",
      "pinDigest",
      "proofs",
    ]);
    const { epochCount, proofs } = state;
    check(
      state.format === format &&
        state.revision === SIMD_0772.revision &&
        Object.keys(network).every((k) => state[k] === network[k]) &&
        Number.isSafeInteger(epochCount) &&
        epochCount >= 2 &&
        epochCount <= records.length &&
        state.pinDigest === pinDigest(pins, epochCount),
      "Finality checkpoint does not match the trusted network or epoch records.",
    );
    check(
      Array.isArray(proofs) && proofs.length <= maxVotes,
      "Invalid checkpoint proof count.",
    );
    for (let i = 0; i < proofs.length; i++) {
      const row = fields(Object.getOwnPropertyDescriptor(proofs, i)?.value, [
        "epoch",
        "slot",
        "blockId",
        "chunks",
      ]);
      const { chunks } = row;
      check(
        Array.isArray(chunks) &&
          chunks.length > 0 &&
          chunks.length <= 3 * 4096 &&
          chunks.length % 3 === 0 &&
          voteCount + chunks.length / 3 <= maxVotes,
        "Invalid checkpoint vote count.",
      );
      const datagrams = [];
      for (let j = 0; j < chunks.length; j++)
        datagrams.push(
          binary(
            Object.getOwnPropertyDescriptor(chunks, j)?.value,
            [1156, 336],
          ),
        );
      const votes = assembleFinalityVotes(datagrams, shredVersion);
      const first = votes[0];
      const effective = eligibleEpoch(first.slot, first.voteAccount);
      check(
        first.slot === row.slot &&
          first.blockId === row.blockId &&
          effective !== undefined &&
          effective === row.epoch &&
          BigInt(effective) <
            BigInt(activationEpoch) + BigInt(epochCount) - 1n &&
          !blocks.has(blockKey(first)),
        "Invalid or duplicate checkpoint block.",
      );
      for (const vote of votes)
        check(accept(vote) !== "dropped", "Invalid checkpoint vote.");
    }
  }
  if (saved !== undefined) restore(saved);
  if (storage)
    storage.open({ network, pins, epochCount: records.length }, accept);

  function inspectBlock(input) {
    const target = block(input);
    const { lastVerified } = verifier.status();
    const certificate = certificateAt(target.slot);
    const proof = blocks.get(blockKey(target))?.tally.summary() ?? null;
    let state;
    if (certificate && certificate.blockId !== target.blockId)
      state = "different-block";
    else if (!proof) state = "unseen";
    else if (!proof.directProofVerified) state = "collecting";
    else if (!lastVerified || BigInt(lastVerified.epoch) < BigInt(proof.epoch))
      state = "waiting-for-epoch";
    else {
      verifier.verifyBlock(target);
      state = "verified";
    }
    return Object.freeze({ ...target, state, proof });
  }

  function exportBundle(target) {
    const result = verifier.verifyBlock(target);
    const end = Number(
      BigInt(result.certificate.epoch) - BigInt(activationEpoch),
    );
    // Export only a single quorum per preceding epoch, then the exact target.
    const selected = new Map();
    for (const entry of blocks.values()) {
      if (!entry.complete) continue;
      const index = Number(
        BigInt(entry.target.epoch) - BigInt(activationEpoch),
      );
      if (index >= end) continue;
      const prior = selected.get(index);
      if (!prior || BigInt(entry.target.slot) > BigInt(prior.target.slot))
        selected.set(index, entry);
    }
    selected.set(end, blocks.get(blockKey(result)));
    let votes = 0;
    for (const entry of selected.values()) votes += entry.votes.size;
    check(votes <= 65536, "Proof exceeds the portable bundle limit.");
    const proofs = Array.from({ length: end + 1 }, (_, index) =>
      proof(selected.get(index)),
    );
    return {
      revision: SIMD_0772.revision,
      epochs: records.slice(0, end + 2).map(encodeEpoch),
      proofs,
    };
  }

  return Object.freeze({
    push,
    status,
    checkpoint,
    inspectBlock,
    exportBundle,
    verifyBlock: verifier.verifyBlock,
    verifyAncestor: verifier.verifyAncestor,
  });
}
