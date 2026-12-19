import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  createFinalityVerifier,
  verifyFinalityBundle,
} from "qavvi-agent-kit/solana/finality";

const read = (name) =>
  JSON.parse(
    readFileSync(
      new URL(
        "../examples/solana/finality-demo/" + name + ".json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
const bundle = read("bundle");
const trust = read("trust");
const target = read("target");
const unpack = (s) => Buffer.from(s, "base64");
function setup() {
  const verifier = createFinalityVerifier(trust);
  for (const record of bundle.epochs)
    verifier.addEpoch({
      ...record,
      validators: record.validators.map((row) => ({
        ...row,
        publicKey: unpack(row.publicKey),
      })),
    });
  return verifier;
}
test("a live collector drops irrelevant traffic and counts each valid signer only once", () => {
  const verifier = setup();
  const { chunks, ...block } = bundle.proofs[0];
  const watch = verifier.watchBlock(block);
  const [a, b, c, d, e, f] = chunks.map(unpack);
  assert.throws(() => watch.exportProof(), /No direct/);
  assert.equal(watch.push(Buffer.alloc(11)), "dropped");
  assert.equal(watch.push(unpack(bundle.proofs[1].chunks[0])), "dropped");
  assert.equal(watch.push(a), "pending");
  for (const offset of [0, 2, 4, 12, 44]) {
    const wrong = Buffer.from(b);
    wrong[offset] ^= 1;
    assert.equal(watch.push(wrong), "dropped");
  }
  assert.equal(watch.push(a), "dropped");
  assert.equal(watch.push(b), "pending");
  const bad = Buffer.from(c);
  bad[100] ^= 1;
  assert.equal(watch.push(bad), "dropped");
  assert.equal(watch.progress().countedAccounts, 0);
  assert.deepEqual(
    [c, d, b, a].map((chunk) => watch.push(chunk)),
    ["pending", "pending", "pending", "counted"],
  );
  assert.deepEqual(
    [a, b, c].map((chunk) => watch.push(chunk)),
    ["dropped", "dropped", "dropped"],
  );
  assert.equal(watch.progress().countedAccounts, 1);
  assert.equal(verifier.status().lastVerified, null);
  assert.equal(watch.push(f), "pending");
  assert.equal(watch.push(e), "quorum");
  assert.equal(watch.progress().countedAccounts, 2);
  assert.equal(watch.push(c), "closed");
  assert.deepEqual(watch.exportProof(), bundle.proofs[0]);
});
test("streamed quorum survives export and replay but cannot bypass missing epochs", () => {
  const verifier = setup();
  const proofs = [];
  for (const { chunks, ...block } of bundle.proofs) {
    const watch = verifier.watchBlock(block);
    const states = chunks.toReversed().map((s) => watch.push(unpack(s)));
    assert.equal(states.at(-1), "quorum");
    proofs.push(watch.exportProof());
    if (block.epoch === "12") {
      assert.equal(watch.progress().directProofVerified, true);
      assert.equal(verifier.status().missingEpoch, "11");
      assert.throws(() => verifier.verifyBlock(target), /earlier epoch/);
      assert.throws(
        () => verifyFinalityBundle({ ...bundle, proofs }, trust, target),
        /earlier epoch/,
      );
    }
  }
  const result = verifier.verifyBlock(target);
  assert.deepEqual(
    verifyFinalityBundle({ ...bundle, proofs }, trust, target),
    result,
  );
  assert.equal(result.transactionInclusionVerified, false);
  assert.equal(verifier.status().missingEpoch, null);
  assert.throws(
    () =>
      verifyFinalityBundle(
        { ...bundle, epochs: [...bundle.epochs, bundle.epochs[0]] },
        trust,
        target,
      ),
    /Duplicate epoch/,
  );
});

test("a running verifier accepts only sequential independently pinned epochs and keeps its progress", () => {
  const verifier = createFinalityVerifier({
    ...trust,
    epochDigests: trust.epochDigests.slice(0, 2),
  });
  const records = bundle.epochs.map((record) => ({
    ...record,
    validators: record.validators.map((row) => ({
      ...row,
      publicKey: unpack(row.publicKey),
    })),
  }));
  const submit = (proof) =>
    verifier.submitChunks({ ...proof, chunks: proof.chunks.map(unpack) });
  records.slice(0, 2).forEach(verifier.addEpoch);
  submit(bundle.proofs[0]);
  verifier.releaseEpoch("10");
  assert.throws(() => verifier.addEpoch(records[2]));
  for (const epoch of ["11", "13"])
    assert.throws(() => verifier.pinNextEpoch(epoch, trust.epochDigests[2]));
  assert.throws(() => verifier.pinNextEpoch("12", ""));
  verifier.pinNextEpoch("12", trust.epochDigests[2]);
  assert.throws(() => verifier.pinNextEpoch("12", trust.epochDigests[3]));
  verifier.addEpoch(records[2]);
  submit(bundle.proofs[2]);
  assert.equal(verifier.status().lastVerified.epoch, "11");
  verifier.releaseEpoch("11");
  verifier.pinNextEpoch("13", trust.epochDigests[3]);
  verifier.addEpoch(records[3]);
  submit(bundle.proofs[1]);
  assert.equal(verifier.verifyBlock(target).slot, "1250");
});
