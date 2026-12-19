import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  SIMD_0772,
  createFinalityVerifier,
  finalityEpochDigest,
} from "../src/capsules/finality.js";
import { verifyConsensusNative } from "../cli/consensus-audit-native.mjs";

const load = (name) =>
  JSON.parse(
    readFileSync(new URL("./fixtures/simd0772/" + name, import.meta.url)),
  );
const cases = load("cases.json");
const {
  revision,
  genesisHash,
  shredVersion,
  voteAccounts,
  publicKeys,
  votes,
  context,
} = load("inputs.json");
assert.equal(revision, SIMD_0772.revision);
assert.equal(context, SIMD_0772.context);
const [major, minor] = process.versions.node.split(".").map(Number);
const native = major > 24 || (major === 24 && minor >= 8);
const bytes = (s) => Buffer.from(s, "base64");
const pair = (tally) => [Number(tally.signed), Number(tally.total)];

for (const { name, records, steps } of cases) {
  test("SIMD-0772 / " + name, () => {
    const epochs = Object.entries(records).map(([epoch, rows]) => ({
      genesisHash,
      epoch,
      firstSlot: epoch + "00",
      lastSlot: epoch + "99",
      validators: rows.map(([account, key, stake]) => ({
        voteAccount: voteAccounts[account],
        publicKey: publicKeys[key],
        stake: String(stake),
      })),
    }));
    const decoded = epochs.map((record) => ({
      ...record,
      validators: record.validators.map((v) => ({
        ...v,
        publicKey: bytes(v.publicKey),
      })),
    }));
    // Synthetic validator records belong to each case, independently of the packets.
    const trust = {
      genesisHash,
      shredVersion,
      activationEpoch: epochs[0].epoch,
      activationSlot: epochs[0].firstSlot,
      epochDigests: decoded.map(finalityEpochDigest),
    };
    const verifier = createFinalityVerifier(trust);
    decoded.forEach(verifier.addEpoch);
    const streams = new Map();
    const bundle = { revision, epochs, proofs: [] };
    for (const s of steps) {
      const epoch = String(s.vote);
      const { slot, blockId, datagrams } = votes[epoch];
      const block = { epoch, slot, blockId };
      if (!streams.has(epoch)) {
        streams.set(epoch, verifier.watchBlock(block));
        bundle.proofs.push({ ...block, chunks: datagrams });
      }
      const stream = streams.get(epoch);
      for (const packet of datagrams) stream.push(bytes(packet));
      const tally = stream.progress();
      assert.deepEqual(pair(tally.current), s.current);
      assert.deepEqual(pair(tally.next), s.next);
      assert.equal(tally.directProofVerified, s.direct);
      const { lastVerified, missingEpoch } = verifier.status();
      assert.equal(lastVerified?.slot ?? null, s.lastSlot);
      assert.equal(missingEpoch, s.gap);

      // The native verifier consumes distinct certificates, not retransmissions.
      if (!native) continue;
      const verify = () =>
        verifyConsensusNative(bundle, trust, { slot, blockId });
      if (!s.direct) {
        assert.throws(
          verify,
          name === "signature-only-valid-with-next-key"
            ? /OpenSSL rejected a finalization vote/
            : /Insufficient common stake/,
        );
      } else if (s.gap !== null) {
        assert.throws(
          verify,
          /Missing target certificate or earlier epoch proof/,
        );
      } else {
        const expected = bundle.proofs.find((p) => p.slot === s.lastSlot);
        const { trace } = verifyConsensusNative(bundle, trust, {
          slot: s.lastSlot,
          blockId: expected.blockId,
        });
        assert.equal(trace.length, bundle.proofs.length);
        for (const [i, row] of trace.entries()) {
          assert.deepEqual(pair(row.current), steps[i].current);
          assert.deepEqual(pair(row.next), steps[i].next);
          assert.equal(row.lastVerifiedSlot, steps[i].lastSlot);
          assert.equal(row.missingEpoch, steps[i].gap);
        }
      }
    }
  });
}
