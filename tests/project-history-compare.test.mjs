import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  checkProjectHistoryPin,
  compareProjectHistories,
  compareProjectLaunchObservation,
  verifyProjectHistory,
} from "../src/project-history.mjs";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      new URL(`./fixtures/project-${name}.json`, import.meta.url),
      "utf8",
    ),
  );
const full = fixture("history");
const other = fixture("qavvi");
const mint = "DKEDqRYTfbUCgpDoEDUMQCkDgKU2AzsviAKe9LLksGEf";
const prefix = { mint, rows: full.rows.slice(0, 2) };
const rotated = { mint, rows: full.rows.slice(0, 3) };
const fork = { mint, rows: [full.rows[0], fixture("alternate")] };

// Fixed fixture pins keep the comparison independent of checkpoint generation.
const checkpoint = {
  format: "qavvi.project-checkpoint.v1",
  mint,
  creator: "79VdAaPM8vmaixKaKepe5QY1k9KjjQiAxT7X4U4vUYox",
  initialFingerprint:
    "1a4300c58ce4db788a717b5d171690b591ad19c2a1881268da1d0ed8f9572716",
  firstHash: "7b045966d9c77a4500ecde7245fa758c5cc1b82fa8a8d178313c5ff26216d2ab",
  sequence: 4,
  headHash: "1115ae415f244e43739a460947390810eec2d6726370dd45f8141b3500362e50",
  activeFingerprint:
    "9cddf68c635429858aa97f703477a8bc10287d78469c0fc5de0999932fd24c6e",
};
const rotationPin = {
  ...checkpoint,
  sequence: 2,
  headHash: rotated.rows[2].hash,
};
const forkPin = {
  ...checkpoint,
  sequence: 1,
  headHash: fork.rows[1].hash,
  activeFingerprint: checkpoint.initialFingerprint,
};

function expectComparison(reference, candidate, pin, status, sharedRecords) {
  const options = { expectedMint: mint, checkpoint: { ...pin } };
  const before = structuredClone([reference, candidate, options]);
  const report = compareProjectHistories(reference, candidate, options);
  assert.deepEqual([reference, candidate, options], before);
  assert.ok(Object.isFrozen(report));
  if (status === "diverged") assert.ok(Object.isFrozen(report.firstDifference));
  assert.deepEqual(report, {
    status,
    referenceRecords: reference.rows.length,
    candidateRecords: candidate.rows.length,
    sharedRecords,
    firstDifference:
      status === "diverged"
        ? {
            sequence: 1,
            referenceHash: reference.rows[1].hash,
            candidateHash: candidate.rows[1].hash,
          }
        : null,
    chainStateVerified: false,
    completenessVerified: false,
  });
}

test("unsigned metadata is ignored and the rotation activates its new key at the pin", () => {
  const copy = structuredClone(rotated);
  copy.snapshot = { creator: other.mint };
  copy.rows[0].proof = fixture("launch").rows[0].proof;
  copy.rows[1].created_at = "2050-01-01T00:00:00Z";
  copy.rows[2].proof = { website: "https://untrusted.example" };
  expectComparison(rotated, copy, rotationPin, "unchanged", 3);
  expectComparison(rotated, full, rotationPin, "advanced", 3);
});

test("only the saved export distinguishes a shorter prefix from a shorter signed fork", () => {
  expectComparison(full, prefix, checkpoint, "shorter", 2);
  expectComparison(full, fork, checkpoint, "diverged", 1);
  expectComparison(fork, full, forkPin, "diverged", 1);
  expectComparison(fork, prefix, forkPin, "diverged", 1);

  const options = { expectedMint: mint, checkpoint };
  for (const candidate of [prefix, fork]) {
    const report = verifyProjectHistory(candidate, options);
    assert.equal(report.status, "shorter");
    assert.equal(report.checkpoint, null);
    assert.deepEqual(report.changes, []);
    const gate = checkProjectHistoryPin(candidate, options);
    assert.equal(gate.status, "shorter");
    assert.equal(gate.allowed, false);
  }
});

function reject(reference, candidate, options) {
  assert.throws(
    () => compareProjectHistories(reference, candidate, options),
    (error) => {
      assert.equal(
        error.message,
        "Could not compare signed project histories against the supplied pins.",
      );
      assert.doesNotMatch(error.message, /https:|northstar|[a-z0-9]{32}/i);
      assert.equal(error.cause, undefined);
      return true;
    },
  );
}

test("the independent mint and exact reference checkpoint are required even if the candidate matches", () => {
  const options = { expectedMint: mint, checkpoint: forkPin };
  for (const invalid of [
    { checkpoint: forkPin },
    { expectedMint: mint },
    { ...options, expectedMint: other.mint },
    { ...options, checkpoint: null },
    { ...options, saveCheckpoint: true },
    { ...options, expectedCreator: other.mint },
    { ...options, initialFingerprint: checkpoint.activeFingerprint },
  ])
    reject(fork, fork, invalid);
  reject(prefix, fork, options);
  reject(full, rotated, { expectedMint: mint, checkpoint: rotationPin });
  reject(rotated, full, { expectedMint: mint, checkpoint });
  reject(rotated, rotated, {
    expectedMint: mint,
    checkpoint: {
      ...rotationPin,
      activeFingerprint: checkpoint.initialFingerprint,
    },
  });
  reject(fork, other, options);
  reject(fork, { ...other, mint }, options);
});

test("both histories must verify to the end even after an earlier disagreement", () => {
  const referenceOptions = { expectedMint: mint, checkpoint };
  const forkOptions = { expectedMint: mint, checkpoint: forkPin };
  const changed = structuredClone(full);
  changed.rows[4].record.walletSignature = full.rows[3].record.walletSignature;
  reject(changed, fork, referenceOptions);
  reject(fork, changed, forkOptions);
  const spliced = { mint, rows: [...fork.rows, ...full.rows.slice(2)] };
  reject(spliced, full, referenceOptions);
  reject(full, spliced, referenceOptions);
  reject({ ...fork, more: true }, full, forkOptions);
  reject(fork, { ...full, more: true }, forkOptions);
});

test("matching signed hashes still require a valid launch transaction in each export", () => {
  const original = fixture("mainnet-observation").export;
  const expectedMint = original.mint;
  const { checkpoint } = verifyProjectHistory(original, { expectedMint });
  const options = { expectedMint, checkpoint };
  const result = compareProjectHistories(original, original, options);
  assert.equal(result.status, "unchanged");
  assert.equal(result.sharedRecords, 1);
  assert.equal(result.chainStateVerified, false);
  const unrelated = structuredClone(original);
  unrelated.rows[0].proof = fixture("launch").rows[0].proof;
  reject(original, unrelated, options);
  reject(unrelated, original, options);
});

test("slot and fee claims are independent of signed differences, pin policy and RPC evidence", () => {
  const { export: original, evidence } = fixture("mainnet-observation");
  const expectedMint = original.mint;
  const { checkpoint } = verifyProjectHistory(original, { expectedMint });
  const pins = { expectedMint, checkpoint };
  const gate = checkProjectHistoryPin(original, pins);
  const reference = { slot: 485011906, feeLamports: 10000 };
  for (const [slot, feeLamports] of [
    [485011906, 10000],
    [485011907, 10000],
    [485011906, 10001],
    [485011905, 9999],
  ]) {
    const changed = structuredClone(original);
    const execution = changed.rows[0].proof.execution;
    execution.slot = slot;
    execution.meta.fee = feeLamports;
    execution.meta.logMessages = ["\n::error::untrusted"];
    const candidate = { slot, feeLamports };
    const slotChanged = slot !== reference.slot;
    const feeChanged = feeLamports !== reference.feeLamports;
    for (const reversed of [false, true]) {
      const report = reversed
        ? compareProjectHistories(changed, original, pins)
        : compareProjectHistories(original, changed, pins);
      assert.deepEqual(report, {
        status: "unchanged",
        referenceRecords: 1,
        candidateRecords: 1,
        sharedRecords: 1,
        firstDifference: null,
        launchClaims: {
          reference: reversed ? candidate : reference,
          candidate: reversed ? reference : candidate,
          slotChanged,
          feeChanged,
          executionVerified: false,
        },
        chainStateVerified: false,
        completenessVerified: false,
      });
      assert.ok(Object.isFrozen(report.launchClaims));
      assert.ok(Object.isFrozen(report.launchClaims.reference));
      assert.ok(Object.isFrozen(report.launchClaims.candidate));
    }
    assert.deepEqual(
      verifyProjectHistory(changed, pins).checkpoint,
      checkpoint,
    );
    assert.deepEqual(checkProjectHistoryPin(changed, pins), gate);
    if (slotChanged || feeChanged)
      assert.throws(() =>
        compareProjectLaunchObservation(changed, pins, evidence),
      );
    else
      assert.equal(
        compareProjectLaunchObservation(changed, pins, evidence)
          .transactionMatched,
        true,
      );
  }
});

test("the comparison retains verified input snapshots even if the original is edited during replay", () => {
  const original = fixture("launch");
  const candidate = structuredClone(original);
  const expectedMint = original.mint;
  const { checkpoint } = verifyProjectHistory(original, { expectedMint });
  candidate.rows[0].proof.execution.slot++;
  candidate.rows = new Proxy(candidate.rows, {
    getOwnPropertyDescriptor(rows, field) {
      if (field === "0") {
        const execution = original.rows[0].proof.execution;
        execution.slot++;
        execution.meta.fee++;
      }
      return Reflect.getOwnPropertyDescriptor(rows, field);
    },
  });
  const report = compareProjectHistories(original, candidate, {
    expectedMint,
    checkpoint,
  });
  assert.equal(original.rows[0].proof.execution.slot, 101);
  assert.deepEqual(report.launchClaims, {
    reference: { slot: 100, feeLamports: 10000 },
    candidate: { slot: 101, feeLamports: 10000 },
    slotChanged: true,
    feeChanged: false,
    executionVerified: false,
  });
});

test("reporting unsigned claims never relaxes number or sponsored funding checks", () => {
  for (const original of fixture("launch-profiles")) {
    const expectedMint = original.mint;
    const { checkpoint } = verifyProjectHistory(original, { expectedMint });
    const pins = { expectedMint, checkpoint };
    const changed = structuredClone(original);
    const execution = changed.rows[0].proof.execution;
    execution.slot++;
    assert.equal(
      compareProjectHistories(original, changed, pins).launchClaims.slotChanged,
      true,
    );
    if (original.rows[0].record.payload.sponsor) {
      execution.meta.fee++;
      reject(original, changed, pins);
      reject(changed, original, pins);
    }
    execution.meta.fee = Number.MAX_SAFE_INTEGER + 1;
    reject(original, changed, pins);
    execution.meta.fee = original.rows[0].proof.execution.meta.fee;
    execution.slot = 0;
    reject(changed, original, pins);
  }
});

test("shared sponsored launches report only which unsigned balances differ", () => {
  const versions = [];
  for (const original of fixture("launch-profiles")) {
    const expectedMint = original.mint;
    const { checkpoint } = verifyProjectHistory(original, { expectedMint });
    const pins = { expectedMint, checkpoint };
    const { record, proof } = original.rows[0];
    const baseline = compareProjectHistories(original, original, pins);
    if (!record.payload.sponsor) {
      assert.equal(
        Object.hasOwn(baseline.launchClaims, "sponsoredBalances"),
        false,
      );
      continue;
    }
    versions.push(proof.execution.version);
    const reading = {
      slot: proof.execution.slot,
      feeLamports: proof.execution.meta.fee,
    };
    const gate = checkProjectHistoryPin(original, pins);
    for (const edit of ["none", "payer", "last", "deposits"]) {
      const changed = structuredClone(original);
      const { preBalances, postBalances } =
        changed.rows[0].proof.execution.meta;
      if (edit === "payer" || edit === "last") {
        const i = edit === "payer" ? 0 : preBalances.length - 1;
        preBalances[i]++;
        postBalances[i]++;
      } else if (edit === "deposits") {
        postBalances[2]++;
        postBalances[3]--;
      }
      for (const [a, b] of [
        [original, changed],
        [changed, original],
      ]) {
        const comparison = compareProjectHistories(a, b, pins);
        assert.equal(comparison.status, "unchanged");
        assert.deepEqual(comparison.launchClaims, {
          reference: reading,
          candidate: reading,
          slotChanged: false,
          feeChanged: false,
          sponsoredBalances: {
            preChanged: edit === "payer" || edit === "last",
            postChanged: edit !== "none",
          },
          executionVerified: false,
        });
        assert.ok(Object.isFrozen(comparison.launchClaims.sponsoredBalances));
      }
      assert.deepEqual(checkProjectHistoryPin(changed, pins), gate);
      assert.deepEqual(
        verifyProjectHistory(changed, pins).checkpoint,
        checkpoint,
      );
    }
    const invalid = structuredClone(original);
    invalid.rows[0].proof.execution.meta.preBalances[0]++;
    reject(original, invalid, pins);
    reject(invalid, original, pins);
  }
  assert.deepEqual(versions, ["legacy", 0]);
});
