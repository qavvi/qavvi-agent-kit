// Persistent observer. Only verified signatures are journaled. The index keeps
// small references in memory and reads the required votes on proof export.
import { createHash } from "node:crypto";
import { SIMD_0772, binary } from "./finality-core.js";
import { buildObserver } from "./finality-observer.js";
import {
  assembleFinalityVotes,
  encodeVerifiedChunks,
} from "./finality-wire.js";
import { openFinalityJournal } from "./finality-journal.js";

const hash = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const unavailable = () =>
  Error(
    "Finality index unavailable. Reopen with the latest trusted journal digest.",
  );

export function openFinalityIndex({ path, trust, epochs, anchor }) {
  let journal, observer;
  let failed = false;
  let closed = false;
  let currentRow;
  let version;
  // Commit to each prefix once. Appending newly authenticated epochs must
  // preserve the exact records used by all prior votes, including nonvoters.
  const commitments = [];
  function open({ network, pins, epochCount }, accept) {
    version = network.shredVersion;
    const header = JSON.stringify({
      format: "qavvi.simd-0772.index.v1",
      revision: SIMD_0772.revision,
      ...network,
      activationPins: pins.slice(0, 2),
    });
    let commitment = hash(header);
    for (let i = 0; i < epochCount; i++) {
      commitment = hash(commitment + pins[i]);
      commitments.push(commitment);
    }
    journal = openFinalityJournal({ path, header, anchor });
    let prefix = 2;
    journal.replay((text, sequence) => {
      const row = JSON.parse(text);
      if (!Array.isArray(row) || row.length !== 3)
        throw Error("Invalid vote journal row.");
      const [count, digest, chunks] = row;
      if (
        !Number.isInteger(count) ||
        count < prefix ||
        count > epochCount ||
        digest !== commitments[count - 1] ||
        !Array.isArray(chunks) ||
        chunks.length !== 3
      )
        throw Error(
          "Finality journal replay requires the original trusted epoch records.",
        );
      prefix = count;
      const [vote] = assembleFinalityVotes(
        chunks.map((s) => binary(s, [1156, 336])),
        version,
      );
      currentRow = {
        sequence,
        text,
        count,
        activationEpoch: network.activationEpoch,
      };
      const result = accept(vote);
      if (result !== "counted" && result !== "quorum")
        throw Error("Journal contains an invalid or repeated vote.");
      currentRow = undefined;
    });
  }
  function retain(vote, epoch) {
    const count = currentRow?.count ?? commitments.length;
    const text = JSON.stringify([
      count,
      commitments[count - 1],
      encodeVerifiedChunks(vote, version),
    ]);
    let sequence;
    if (currentRow) {
      const index = BigInt(epoch) - BigInt(currentRow.activationEpoch);
      if (index >= BigInt(count - 1) || currentRow.text !== text)
        throw Error("Journal vote outside its authenticated epoch range.");
      sequence = currentRow.sequence;
    } else {
      sequence = journal.append(text).count;
    }
    return { sequence, digest: hash(text) };
  }
  function chunks(ref) {
    try {
      const text = journal.read(ref.sequence);
      if (hash(text) !== ref.digest) throw unavailable();
      return JSON.parse(text)[2];
    } catch {
      failed = true;
      throw unavailable();
    }
  }

  try {
    observer = buildObserver(trust, epochs, undefined, {
      maxVotes: 262144,
      open,
      retain,
      chunks,
    });
  } catch (error) {
    journal?.close();
    throw error;
  }
  function head() {
    if (closed) throw unavailable();
    return journal.head();
  }
  function active() {
    if (closed || failed) throw unavailable();
    // Fail on a concurrent writer before serving a cached decision.
    head();
  }
  function push(bytes) {
    if (closed || failed) throw unavailable();
    try {
      return observer.push(bytes);
    } catch (error) {
      // No quorum or tally can be served after a failed append, conflict or
      // resource limit. Leave the last durable digest accessible for recovery.
      failed = true;
      throw error;
    }
  }
  return Object.freeze({
    head,
    push,
    status() {
      active();
      return observer.status();
    },
    inspectBlock(target) {
      active();
      return observer.inspectBlock(target);
    },
    verifyBlock(target) {
      active();
      return observer.verifyBlock(target);
    },
    exportBundle(target) {
      active();
      const bundle = observer.exportBundle(target);
      active();
      return bundle;
    },
    async verifyAncestor(...args) {
      active();
      const result = await observer.verifyAncestor(...args);
      active();
      return result;
    },
    close() {
      if (!closed) {
        closed = true;
        journal.close();
      }
    },
  });
}
