// Draft SIMD-0772. Verifies block votes under separately authenticated epoch
// records. No RPC fallback and no transaction inclusion or payment decision.
import { fields, address } from "./wire.js";
import { authenticateFinalityEpoch } from "./finality-stake.js";
import {
  assembleFinalityVotes,
  verifyFinalityVote,
  createFilteredCollector,
  encodeVerifiedChunks,
} from "./finality-wire.js";

export const SIMD_0772 = Object.freeze({
  proposal: "SIMD-0772",
  revision: "2d40958ce17c733d52a230d374ba1961734c3844",
  draft: true,
  scheme: "ML-DSA-44",
  context: "ALPENGLOW_PQF",
});

function check(ok, message) {
  if (!ok) throw Error(message);
}
function u64(n) {
  check(
    typeof n === "string" &&
      /^(0|[1-9][0-9]{0,19})$/.test(n) &&
      BigInt(n) <= 0xffffffffffffffffn,
    "Expected a decimal u64.",
  );
  return BigInt(n);
}
export function block(input) {
  const { slot, blockId } = fields(input, ["slot", "blockId"]);
  u64(slot);
  address(blockId);
  return Object.freeze({ slot, blockId });
}
function tally(signed, total) {
  return Object.freeze({
    signed: String(signed),
    total: String(total),
    met: 5n * signed >= 3n * total,
  });
}

// Count only vote accounts admitted in both epochs. A different E+1 key
// does not change which key is used to authenticate the block in E.
function createTally(target, current, next) {
  const seen = new Set();
  let count = 0,
    stake = 0n,
    nextStake = 0n;
  function add(input) {
    const vote = fields(input, ["slot", "blockId", "voteAccount", "signature"]);
    check(
      vote.slot === target.slot && vote.blockId === target.blockId,
      "Unexpected vote target.",
    );
    check(!seen.has(vote.voteAccount), "Duplicate vote account.");
    const voter = current.validators.get(vote.voteAccount);
    check(voter, "Vote account not admitted in the block epoch.");
    check(
      verifyFinalityVote(vote, voter.publicKey) === true,
      "Invalid finalization vote.",
    );
    seen.add(vote.voteAccount);
    const carried = next.validators.get(vote.voteAccount);
    if (carried) {
      count++;
      stake += voter.stake;
      nextStake += carried.stake;
    }
  }
  function summary() {
    const first = tally(stake, current.totalStake);
    const second = tally(nextStake, next.totalStake);
    return Object.freeze({
      ...target,
      epoch: current.epoch,
      countedAccounts: count,
      current: first,
      next: second,
      directProofVerified: first.met && second.met,
    });
  }
  return { add, summary };
}

export function createFinalityVerifier(trust) {
  return createFinalityEngine(trust).verifier;
}

// Private entry point shared with the multiplexed observer. Keep all counting,
// conflict detection and reporting decisions within this module.
export function createFinalityEngine(trust) {
  const {
    genesisHash,
    shredVersion,
    activationEpoch,
    activationSlot,
    epochDigests,
  } = fields(trust, [
    "genesisHash",
    "shredVersion",
    "activationEpoch",
    "activationSlot",
    "epochDigests",
  ]);
  address(genesisHash);
  const start = u64(activationEpoch);
  const activation = u64(activationSlot);
  check(
    Number.isInteger(shredVersion) &&
      shredVersion >= 0 &&
      shredVersion <= 65535,
    "Invalid trusted shred version.",
  );
  check(
    Array.isArray(epochDigests) &&
      epochDigests.length >= 2 &&
      epochDigests.length <= 65536,
    "Supply a trusted pin for every epoch from activation through the next epoch.",
  );
  check(
    start + BigInt(epochDigests.length - 1) <= 0xffffffffffffffffn,
    "Epoch range exceeds u64.",
  );
  const pins = [];
  for (let i = 0; i < epochDigests.length; i++) {
    const pin = Object.getOwnPropertyDescriptor(epochDigests, i)?.value;
    check(
      typeof pin === "string" && /^[0-9a-f]{64}$/.test(pin),
      "Invalid epoch digest.",
    );
    pins.push(pin);
  }

  const records = new Map();
  const ranges = [];
  const certificates = new Map();
  const highest = new Map();
  let halted = false;
  function running() {
    check(
      !halted,
      "Finality reporting halted after conflicting direct proofs.",
    );
  }
  let loaded = 0;
  let contiguous = start - 1n;
  let furthest = contiguous;

  // Append-only. Data from the vote transport must never select these pins.
  function pinNextEpoch(epoch, digest) {
    running();
    check(
      pins.length < 65536 && u64(epoch) === start + BigInt(pins.length),
      "Expected the next unpinned epoch.",
    );
    check(
      typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest),
      "Invalid epoch digest.",
    );
    pins.push(digest);
  }

  function addEpoch(input) {
    const epoch = u64(
      input && Object.getOwnPropertyDescriptor(input, "epoch")?.value,
    );
    const i = Number(epoch - start);
    check(
      i >= 0 && i < pins.length && i <= ranges.length,
      "Load pinned epoch records in order from activation.",
    );
    const record = authenticateFinalityEpoch(input, pins[i]);
    check(
      record.genesisHash === genesisHash && record.epoch === String(epoch),
      "Unexpected network or epoch.",
    );
    const first = u64(record.firstSlot);
    const last = u64(record.lastSlot);
    check(
      i === 0
        ? first <= activation && activation <= last
        : first === ranges[i - 1] + 1n,
      "Epoch slots disagree with activation or preceding epoch.",
    );
    if (records.has(epoch)) return;
    check(
      loaded + record.validators.size <= 65536,
      "Release old epoch records before loading more.",
    );
    ranges[i] = last;
    records.set(epoch, record);
    loaded += record.validators.size;
  }

  function releaseEpoch(epoch) {
    const id = u64(epoch);
    const record = records.get(id);
    if (record) {
      records.delete(id);
      loaded -= record.validators.size;
    }
  }

  function status() {
    running();
    return Object.freeze({
      lastVerified: highest.get(contiguous) ?? null,
      missingEpoch: furthest > contiguous ? String(contiguous + 1n) : null,
    });
  }

  function votingSet({ epoch, slot, blockId }) {
    running();
    const target = block({ slot, blockId });
    const id = u64(epoch);
    const current = records.get(id);
    const next = records.get(id + 1n);
    check(current && next, "Both pinned epoch records are required.");
    check(
      BigInt(slot) >= activation &&
        BigInt(slot) >= BigInt(current.firstSlot) &&
        BigInt(slot) <= BigInt(current.lastSlot),
      "Slot outside active block epoch.",
    );
    return { current, next, tally: createTally(target, current, next) };
  }

  function recordProof(proof) {
    running();
    if (!proof.directProofVerified) return proof;
    const { slot, blockId } = proof;
    const id = BigInt(proof.epoch);
    const previous = certificates.get(slot);
    if (previous && previous.blockId !== blockId) {
      halted = true;
      throw Object.assign(
        Error("Conflicting direct proofs for the same slot."),
        { code: "QAVVI_FINALITY_CONFLICT" },
      );
    }
    check(
      previous || certificates.size < 65536,
      "Proof capacity reached. Replay from saved evidence.",
    );
    certificates.set(slot, proof);
    if (!highest.has(id) || BigInt(highest.get(id).slot) < BigInt(slot))
      highest.set(id, proof);
    if (id > furthest) furthest = id;
    // A later certificate remains pending until every earlier epoch has a
    // direct proof. A late proof may unlock several pending epochs at once.
    while (highest.has(contiguous + 1n)) contiguous++;
    return proof;
  }

  function submitVotes(input) {
    const accepted = fields(input, ["epoch", "slot", "blockId", "votes"]);
    const { current, tally } = votingSet(accepted);
    const { votes } = accepted;
    const length = Array.isArray(votes) ? votes.length : 0;
    check(
      length > 0 && length <= current.validators.size,
      "Expected at most one vote per admitted account.",
    );
    for (let i = 0; i < length; i++)
      tally.add(Object.getOwnPropertyDescriptor(votes, i)?.value);
    return recordProof(tally.summary());
  }

  // One collector per requested block. Invalid traffic cannot poison a voter:
  // attribute weight only after a complete, valid vote. Batch mode stays strict.
  function watchBlock(input) {
    const expected = fields(input, ["epoch", "slot", "blockId"]);
    const { current, next, tally } = votingSet(expected);
    const accepted = new Map();
    const collector = createFilteredCollector(
      shredVersion,
      current.validators.size,
      ({ slot, blockId, voteAccount }) =>
        slot === expected.slot &&
        blockId === expected.blockId &&
        current.validators.has(voteAccount) &&
        next.validators.has(voteAccount) &&
        !accepted.has(voteAccount),
    );
    let complete = false;
    return Object.freeze({
      push(bytes) {
        running();
        if (complete) return "closed";
        const result = collector.push(bytes);
        if (result.status === "dropped") return "dropped";
        if (result.status === "pending") return "pending";
        const { vote } = result;
        try {
          tally.add(vote);
        } catch {
          return "dropped";
        }
        accepted.set(vote.voteAccount, vote);
        const summary = tally.summary();
        if (!summary.directProofVerified) return "counted";
        recordProof(summary);
        complete = true;
        collector.clear();
        return "quorum";
      },
      progress() {
        running();
        return tally.summary();
      },
      exportProof() {
        running();
        check(complete, "No direct proof to export.");
        const chunks = Array.from(accepted.values()).flatMap((vote) =>
          encodeVerifiedChunks(vote, shredVersion),
        );
        return { ...expected, chunks };
      },
    });
  }

  function submitChunks(input) {
    const { epoch, slot, blockId, chunks } = fields(input, [
      "epoch",
      "slot",
      "blockId",
      "chunks",
    ]);
    return submitVotes({
      epoch,
      slot,
      blockId,
      votes: assembleFinalityVotes(chunks, shredVersion),
    });
  }

  function direct(target) {
    running();
    const cert = certificates.get(target.slot);
    check(cert && cert.blockId === target.blockId, "No matching direct proof.");
    check(
      BigInt(cert.epoch) <= contiguous,
      "Missing direct proof in an earlier epoch.",
    );
    return cert;
  }
  function result(target, cert, depth) {
    return Object.freeze({
      ...target,
      genesisHash,
      revision: SIMD_0772.revision,
      draft: true,
      scope: "block-only",
      kind: depth ? "ancestor" : "direct",
      certificate: cert,
      parentLinks: depth,
      transactionInclusionVerified: false,
    });
  }
  function verifyBlock(target) {
    const requested = block(target);
    return result(requested, direct(requested), 0);
  }

  // Parent IDs must come from the application's authenticated block replay.
  // Never interpret an untrusted list of parent names as an inclusion proof.
  async function verifyAncestor(target, descendant, authenticatedParent) {
    const requested = block(target);
    let child = block(descendant);
    const cert = direct(child);
    check(
      typeof authenticatedParent === "function" &&
        BigInt(child.slot) > BigInt(requested.slot),
      "Expected a later block and an authenticated parent reader.",
    );
    const path = new Map();
    while (BigInt(child.slot) > BigInt(requested.slot)) {
      check(path.size < 65536, "Ancestry path too long.");
      const parent = block(await authenticatedParent(child));
      check(
        BigInt(parent.slot) < BigInt(child.slot),
        "Parent slot must decrease.",
      );
      path.set(parent.slot, parent.blockId);
      child = parent;
    }
    check(
      child.slot === requested.slot && child.blockId === requested.blockId,
      "Ancestry does not reach the requested block.",
    );
    // Recheck all links after the last await. Concurrent votes may have arrived.
    running();
    for (const [slot, known] of certificates) {
      if (
        BigInt(slot) >= BigInt(requested.slot) &&
        BigInt(slot) < BigInt(cert.slot)
      )
        check(
          path.get(slot) === known.blockId,
          "Parent conflicts with direct proof.",
        );
    }
    return result(requested, cert, path.size);
  }

  // Resolve a packet against local authenticated epoch boundaries. A sender
  // never chooses which record, key or weight will authenticate its vote.
  function eligibleEpoch(slot, voteAccount) {
    const n = BigInt(slot);
    if (n < activation) return;
    let low = 0,
      high = ranges.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (ranges[mid] < n) low = mid + 1;
      else high = mid;
    }
    const id = start + BigInt(low);
    if (
      records.get(id)?.validators.has(voteAccount) &&
      records.get(id + 1n)?.validators.has(voteAccount)
    )
      return String(id);
  }

  const verifier = Object.freeze({
    pinNextEpoch,
    addEpoch,
    releaseEpoch,
    status,
    watchBlock,
    submitVotes,
    submitChunks,
    verifyBlock,
    verifyAncestor,
  });
  return {
    verifier,
    running,
    eligibleEpoch,
    votingSet,
    recordProof,
    certificateAt: (slot) => certificates.get(slot),
    network: { genesisHash, activationSlot, activationEpoch, shredVersion },
    pins,
  };
}

// Portable, JSON-compatible transport for recorded datagrams. The proof file
// deliberately contains neither trust pins nor the verifier's expected target.
export function binary(text, lengths) {
  check(
    typeof text === "string" &&
      lengths.some((n) => Math.ceil(n / 3) * 4 === text.length),
    "Unexpected base64 size.",
  );
  const bytes = atob(text);
  check(
    lengths.includes(bytes.length) && btoa(bytes) === text,
    "Non-canonical base64.",
  );
  return Uint8Array.from(bytes, (c) => c.charCodeAt(0));
}

export function verifyFinalityBundle(bundle, trust, target) {
  return runBundle(bundle, trust, target);
}

// Publish the trace only after the whole bundle and target pass.
export function replayFinalityBundle(bundle, trust, target) {
  const trace = [];
  const result = runBundle(bundle, trust, target, trace);
  return Object.freeze({ result, trace: Object.freeze(trace) });
}

export function loadEpochs(verifier, epochs, onRecord) {
  check(
    Array.isArray(epochs) && epochs.length >= 2 && epochs.length <= 65536,
    "Invalid finality epoch records.",
  );
  let totalRows = 0;
  const seenEpochs = new Set();
  for (let index = 0; index < epochs.length; index++) {
    const epoch = Object.getOwnPropertyDescriptor(epochs, index)?.value;
    const record = fields(epoch, [
      "epoch",
      "genesisHash",
      "firstSlot",
      "lastSlot",
      "validators",
    ]);
    check(!seenEpochs.has(record.epoch), "Duplicate epoch record.");
    seenEpochs.add(record.epoch);
    const rows = record.validators;
    check(
      Array.isArray(rows) &&
        rows.length <= 4096 &&
        (totalRows += rows.length) <= 65536,
      "Too many validators in bundle.",
    );
    const validators = [];
    for (let i = 0; i < rows.length; i++) {
      const row = Object.getOwnPropertyDescriptor(rows, i)?.value;
      const parsed = fields(row, ["voteAccount", "stake", "publicKey"]);
      parsed.publicKey = binary(parsed.publicKey, [1312]);
      validators.push(parsed);
    }
    record.validators = validators;
    verifier.addEpoch(record);
    onRecord?.(record);
  }
}

function runBundle(bundle, trust, target, trace) {
  const requested = block(target);
  return verifierFromBundle(bundle, trust, trace).verifyBlock(requested);
}

// Keep all authenticated direct certificates available for ancestor checks,
// including those outside the requested descendant's own epoch.
export function verifierFromBundle(bundle, trust, trace) {
  const verifier = createFinalityVerifier(trust);
  const { revision, epochs, proofs } = fields(bundle, [
    "revision",
    "epochs",
    "proofs",
  ]);
  check(
    revision === SIMD_0772.revision,
    "Unexpected SIMD-0772 draft revision.",
  );
  check(
    Array.isArray(proofs) && proofs.length > 0 && proofs.length <= 65536,
    "Invalid proof bundle.",
  );
  loadEpochs(verifier, epochs);
  let totalChunks = 0;
  const seen = new Set();
  for (let i = 0; i < proofs.length; i++) {
    const proof = Object.getOwnPropertyDescriptor(proofs, i)?.value;
    const { epoch, slot, blockId, chunks } = fields(proof, [
      "epoch",
      "slot",
      "blockId",
      "chunks",
    ]);
    check(!seen.has(slot), "Duplicate proof slot.");
    seen.add(slot);
    check(
      Array.isArray(chunks) &&
        chunks.length <= 3 * 4096 &&
        (totalChunks += chunks.length) <= 3 * 65536,
      "Too many datagrams in bundle.",
    );
    const verified = verifier.submitChunks({
      epoch,
      slot,
      blockId,
      chunks: Array.from({ length: chunks.length }, (_, index) =>
        binary(Object.getOwnPropertyDescriptor(chunks, index)?.value, [
          1156, 336,
        ]),
      ),
    });
    check(
      verified.directProofVerified,
      "Insufficient stake for a direct proof.",
    );
    if (trace) {
      const { lastVerified, missingEpoch } = verifier.status();
      trace.push(
        Object.freeze({
          epoch,
          slot,
          current: verified.current,
          next: verified.next,
          missingEpoch,
          lastVerifiedSlot: lastVerified?.slot ?? null,
        }),
      );
    }
  }
  return verifier;
}
