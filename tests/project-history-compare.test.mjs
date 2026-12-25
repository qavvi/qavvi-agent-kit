import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  checkProjectHistoryPin,
  compareProjectHistories,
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
