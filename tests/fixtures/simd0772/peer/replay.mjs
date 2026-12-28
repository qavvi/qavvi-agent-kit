// Adapter for the checked-in synthetic cases only. The scenario supplies the
// authenticated transport identity and the epoch data a real node must pin.
import assert from "node:assert/strict";
import bs58 from "bs58";
import { finalityEpochDigest } from "qavvi-agent-kit/solana/finality";
import {
  createPeerVoteCollector,
  decodePeerVoteChunk,
  peerRankDigest,
  votePeerRevision,
} from "qavvi-agent-kit/solana/vote-peer";
import { createFinalityEngine } from "../../../../src/capsules/finality-core.js";

const pair = ({ signed, total }) => [Number(signed), Number(total)];

function runCase(inputs, { name, records, peers, steps, maxPending }) {
  if (maxPending !== undefined) assert.equal(maxPending, 1, "Expected maxPending of 1");
  const { genesisHash, shredVersion, publicKeys, voteAccounts, votes } = inputs;
  const sources = Object.entries(records).map(([epoch, rows]) => {
    const record = {
      epoch, genesisHash, firstSlot: epoch + "00", lastSlot: epoch + "99",
      validators: rows.map(([alias, key, stake]) => ({
        voteAccount: voteAccounts[alias],
        publicKey: Buffer.from(publicKeys[key], "base64"),
        stake: String(stake),
      })),
    };
    const epochDigest = finalityEpochDigest(record);
    const rankMap = rows.map(([alias]) => ({
      voteAccount: voteAccounts[alias],
      identity: peers[epoch][alias],
    }));
    const rankDigest = peerRankDigest(epochDigest, rankMap);
    return { record, epochDigest, rankMap, rankDigest, shredVersion };
  });
  const first = sources[0].record;
  const engine = createFinalityEngine({
    genesisHash, shredVersion,
    activationEpoch: first.epoch, activationSlot: first.firstSlot,
    epochDigests: sources.map(s => s.epochDigest),
  });
  for (const { record } of sources) engine.verifier.addEpoch(record);
  const collector = createPeerVoteCollector(sources, maxPending);
  const tallies = new Map();

  const trace = steps.map(({ vote, arrivals, ...extra }) => {
    assert.deepEqual(extra, {});
    assert.ok(Number.isSafeInteger(vote));
    const epoch = String(vote);
    const { slot, blockId, identity, datagrams } = votes[epoch];
    const explicit = arrivals !== undefined;
    assert.ok(explicit || maxPending === undefined, "maxPending requires arrivals");
    const schedule = explicit ? arrivals : datagrams.map((_, packet) => ({ packet, identity }));
    assert.ok(Array.isArray(schedule) && schedule.length > 0, "Expected packet arrivals");
    const fresh = !explicit && collector.pending === 0;
    if (!tallies.has(slot)) {
      tallies.set(slot, engine.votingSet({ epoch, slot, blockId }).tally);
    }
    const tally = tallies.get(slot);
    let unknownPeers = 0;
    for (const arrival of schedule) {
      assert.deepEqual(Object.keys(arrival).sort(), ["identity", "packet"]);
      const { packet, identity: sender } = arrival;
      assert.ok(Number.isInteger(packet) && packet >= 0 && packet < 3, "Invalid packet index");
      assert.equal(bs58.decode(sender).length, 32, "Invalid peer identity");
      const bytes = Buffer.from(datagrams[packet], "base64");
      // A mismatched fixture must fail even when this sender is unknown
      // or the vote never completes.
      const header = decodePeerVoteChunk(bytes, shredVersion);
      assert.equal(header.chunkIndex, packet);
      assert.equal(header.slot, slot);
      assert.equal(header.blockId, blockId);
      const event = collector.push(sender, bytes);
      if (event.status === "complete") {
        assert.equal(event.epoch, epoch);
        assert.equal(event.vote.slot, slot);
        assert.equal(event.vote.blockId, blockId);
        tally.add(event.vote);
        engine.recordProof(tally.summary());
      } else if (event.status === "dropped" && explicit && event.reason === "unknown-peer") {
        unknownPeers++;
      } else if (event.status === "dropped") {
        // Repeated packets and votes that fail under the epoch's key
        // contribute nothing. Fail loudly on malformed fixture data.
        assert.ok(["duplicate", "signature"].includes(event.reason), event.reason);
      }
    }
    if (fresh) assert.equal(collector.pending, 0);
    const { current, next, directProofVerified } = tally.summary();
    const { lastVerified, missingEpoch } = engine.verifier.status();
    return {
      vote, current: pair(current), next: pair(next), direct: directProofVerified,
      lastSlot: lastVerified?.slot ?? null, gap: missingEpoch,
      ...(explicit ? { pending: collector.pending, unknownPeers } : {}),
    };
  });
  return { name, steps: trace };
}

export function replayPeerCases(inputs) {
  assert.equal(inputs.synthetic, true);
  assert.equal(inputs.revision, votePeerRevision);
  assert.equal(inputs.context, "ALPENGLOW_PQF");
  return {
    revision: votePeerRevision,
    cases: inputs.cases.map(c => runCase(inputs, c)),
  };
}
