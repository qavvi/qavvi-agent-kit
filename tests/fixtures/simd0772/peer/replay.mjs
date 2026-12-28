// Adapter for the checked-in synthetic cases only. The scenario supplies the
// authenticated transport identity and the epoch data a real node must pin.
import assert from "node:assert/strict";
import { finalityEpochDigest } from "qavvi-agent-kit/solana/finality";
import {
  createPeerVoteCollector,
  peerRankDigest,
  votePeerRevision,
} from "qavvi-agent-kit/solana/vote-peer";
import { createFinalityEngine } from "../../../../src/capsules/finality-core.js";

const pair = ({ signed, total }) => [Number(signed), Number(total)];

function runCase(inputs, { name, records, peers, steps }) {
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
  const collector = createPeerVoteCollector(sources);
  const tallies = new Map();

  const trace = steps.map(({ vote }) => {
    const epoch = String(vote);
    const { slot, blockId, identity, datagrams } = votes[epoch];
    if (!tallies.has(slot)) {
      tallies.set(slot, engine.votingSet({ epoch, slot, blockId }).tally);
    }
    const tally = tallies.get(slot);
    for (const data of datagrams) {
      const event = collector.push(identity, Buffer.from(data, "base64"));
      if (event.status === "complete") {
        assert.equal(event.epoch, epoch);
        tally.add(event.vote);
        engine.recordProof(tally.summary());
      } else if (event.status === "dropped") {
        // Repeated packets and votes that fail under the epoch's key
        // contribute nothing. Fail loudly on malformed fixture data.
        assert.ok(["duplicate", "signature"].includes(event.reason), event.reason);
      }
    }
    assert.equal(collector.pending, 0);
    const { current, next, directProofVerified } = tally.summary();
    const { lastVerified, missingEpoch } = engine.verifier.status();
    return {
      vote, current: pair(current), next: pair(next), direct: directProofVerified,
      lastSlot: lastVerified?.slot ?? null, gap: missingEpoch,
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
