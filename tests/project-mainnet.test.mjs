import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { compareProjectLaunchObservation } from "qavvi-agent-kit/solana/project-history";

const load = (name) =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/project-" + name + ".json", import.meta.url),
      "utf8",
    ),
  );
const { export: bundle, evidence } = load("mainnet-observation");
const expectedMint = "3Wzia7X6653AeA1d4Cbpkk9cGMBoyDLVCpGa8vDQavvi";
const compare = (obs, project = bundle) =>
  compareProjectLaunchObservation(project, { expectedMint }, obs);

test("an archived v0 launch matches the separately captured mainnet response", () => {
  const r = compare(evidence);
  assert.equal(
    r.signature,
    "mVGrFzsiUoUuAX1Vwx8AbLMVGWzp5YgV5izudtvrod6R4yt16cVbCcZ9DmrEGTeSfWuDKTPW9KaV1YD5UmViGxJ",
  );
  assert.equal(r.slot, 485011906);
  assert.equal(r.feeLamports, 10000);
  assert.equal(
    r.history.headHash,
    "fd78be75a6e336d669cd51a1b5af550238ce79bda1e07c163ffe16d61532ffa6",
  );
  assert.equal(r.history.launch.version, 0);
  assert.equal(r.history.launch.executionVerified, false);
  assert.equal(r.transactionMatched, true);
  assert.equal(r.consensusVerified, false);
  assert.equal(r.history.chainStateVerified, false);
});

test("a wrong cluster, altered transaction, missing lookup account or bad execution rejects the comparison", () => {
  for (const change of [
    (o) => (o.genesisHash = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG"),
    (o) => (o.transaction = null),
    (o) => o.transaction.slot++,
    (o) => o.transaction.meta.fee++,
    (o) => (o.transaction.meta.err = { InstructionError: [2, 1] }),
    (o) => (o.transaction.version = "legacy"),
    (o) => (o.transaction.transaction[1] = "base58"),
    (o) => (o.transaction.transaction[0] += "A"),
    (o) => delete o.transaction.meta.loadedAddresses,
    (o) => o.transaction.meta.loadedAddresses.writable.reverse(),
    (o) => o.transaction.meta.loadedAddresses.readonly.pop(),
    (o) => (o.transaction.meta.loadedAddresses.readonly[0] = expectedMint),
  ]) {
    const bad = structuredClone(evidence);
    change(bad);
    assert.throws(() => compare(bad), /Could not match/);
  }
  const edited = structuredClone(bundle);
  edited.rows[0].proof.execution.slot++;
  assert.throws(() => compare(evidence, edited), /Could not match/);
});

test("RPC values must be data, never expressions supplied by a provider", () => {
  let access = 0;
  const changed = structuredClone(evidence);
  Object.defineProperty(changed.transaction, "slot", {
    get() {
      access++;
      return 485011906;
    },
  });
  assert.throws(() => compare(changed), /Could not match/);
  assert.equal(access, 0);
});

test("a signed registration has no launch proof to compare", () => {
  const q = load("qavvi");
  assert.throws(
    () =>
      compareProjectLaunchObservation(q, { expectedMint: q.mint }, evidence),
    /Could not match/,
  );
});

test("both sets of reported sponsor balances must match for a sponsored launch", () => {
  const project = load("launch-profiles")[1];
  const options = { expectedMint: project.mint };
  const synthetic = {
    genesisHash: evidence.genesisHash,
    transaction: structuredClone(project.rows[0].proof.execution),
  };
  assert.ok(
    compareProjectLaunchObservation(project, options, synthetic)
      .transactionMatched,
  );
  synthetic.transaction.meta.preBalances[0]++;
  synthetic.transaction.meta.postBalances[0]++;
  assert.throws(
    () => compareProjectLaunchObservation(project, options, synthetic),
    /Could not match/,
  );
});
