import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const cli = resolve("cli/project-history.mjs");
const fixture = (name) =>
  JSON.parse(readFileSync(`tests/fixtures/project-${name}.json`, "utf8"));
const history = fixture("history");
const { rows } = history;
const alternate = fixture("alternate");

// Keep expected pins independent of both the verifier and the candidate.
const mint = "DKEDqRYTfbUCgpDoEDUMQCkDgKU2AzsviAKe9LLksGEf";
const creator = "79VdAaPM8vmaixKaKepe5QY1k9KjjQiAxT7X4U4vUYox";
const initial =
  "1a4300c58ce4db788a717b5d171690b591ad19c2a1881268da1d0ed8f9572716";
const firstHash =
  "7b045966d9c77a4500ecde7245fa758c5cc1b82fa8a8d178313c5ff26216d2ab";
const first = {
  format: "qavvi.project-checkpoint.v1",
  mint,
  creator,
  initialFingerprint: initial,
  firstHash,
  sequence: 0,
  headHash: firstHash,
  activeFingerprint: initial,
};
const second = {
  ...first,
  sequence: 1,
  headHash: "400de7405dcac9608d7f235c8ab8751155061a147e041b53bff8a03024d04ba5",
};
const tip = {
  ...first,
  sequence: 4,
  headHash: "1115ae415f244e43739a460947390810eec2d6726370dd45f8141b3500362e50",
  activeFingerprint:
    "9cddf68c635429858aa97f703477a8bc10287d78469c0fc5de0999932fd24c6e",
};

const file = "private-history.json";
const pin = "private-pin.json";
const strict = "--require-unchanged";
const gate = [file, "--mint", mint, "--checkpoint", pin, strict];
const none = { updates: 0, linkChanges: 0, rotations: 0, treasuryApprovals: 0 };

function run(t, { args = gate, candidate = history, checkpoint = tip } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "qavvi-history-gate-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const files = new Map();
  for (const [name, value] of [
    [file, candidate],
    [pin, checkpoint],
  ]) {
    if (value === null) continue;
    const path = join(cwd, name);
    const content = JSON.stringify(value, null, 2) + "\n";
    writeFileSync(path, content);
    files.set(name, { content, modified: statSync(path).mtimeMs });
  }
  const result = spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.deepEqual(readdirSync(cwd).sort(), [...files.keys()].sort());
  for (const [name, { content, modified }] of files) {
    const path = join(cwd, name);
    assert.equal(statSync(path).mtimeMs, modified);
    assert.ok(readFileSync(path, "utf8") === content, `${name} changed`);
  }
  return result;
}

function comparison(t, input, status, records, pinnedRecords, changes = none) {
  const { stdout, stderr, status: exit } = run(t, input);
  const allowed = status === "unchanged";
  assert.equal(exit, allowed ? 0 : 1, stderr);
  assert.equal(stderr, "");
  assert.ok(Buffer.byteLength(stdout) <= 256);
  const report = JSON.parse(stdout);
  assert.equal(stdout, JSON.stringify(report) + "\n");
  assert.deepEqual(report, {
    status,
    allowed,
    records,
    pinnedRecords,
    changes,
  });
}

function reject(t, input, message, exit = 1) {
  const result = run(t, input);
  assert.equal(result.status, exit);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, message + "\n");
}

test("the history gate allows only a matching signed tip and emits just one summary line", (t) => {
  comparison(t, {}, "unchanged", 5, 5);
  comparison(
    t,
    {
      candidate: { ...history, snapshot: { text: "\n::error::untrusted" } },
      args: [...gate, "--creator", creator, "--key", initial],
    },
    "unchanged",
    5,
    5,
  );
});

test("the history gate blocks signed advances and counts just the new events", (t) => {
  comparison(t, { checkpoint: first }, "advanced", 5, 1, {
    updates: 2,
    linkChanges: 1,
    rotations: 1,
    treasuryApprovals: 1,
  });
  comparison(t, { checkpoint: second }, "advanced", 5, 2, {
    updates: 1,
    linkChanges: 0,
    rotations: 1,
    treasuryApprovals: 1,
  });
});

test("the history gate blocks rollbacks and signed forks without suggesting changes to accept", (t) => {
  const candidate = { mint, rows: rows.slice(0, 2) };
  const checkpoint = { ...second, headHash: alternate.hash };
  comparison(t, { candidate }, "shorter", 2, 5);
  comparison(t, { candidate, checkpoint }, "diverged", 2, 2);
  comparison(t, { checkpoint }, "diverged", 5, 2);
});

test("the history gate rejects missing inputs without starting a baseline", (t) => {
  reject(t, { candidate: null }, "Could not read the local project history.");
  reject(t, { checkpoint: null }, "Could not read the local checkpoint.");
});

test("the history gate rechecks signed rows, completeness and all supplied pins", (t) => {
  const tampered = structuredClone(history);
  tampered.rows[1].record.payload.text = "\n::error::untrusted";
  for (const input of [
    { candidate: tampered },
    { candidate: { ...history, more: true } },
    { checkpoint: { ...tip, sequence: -1 } },
    { args: gate.with(2, creator) },
    { args: [...gate, "--creator", mint] },
    { args: [...gate, "--key", tip.activeFingerprint] },
  ])
    reject(
      t,
      input,
      "Could not verify the project history against the supplied pins.",
    );
});

test("the history gate requires unambiguous pins and forbids saving in either option order", (t) => {
  const save = ["--save-checkpoint", "private-output.json"];
  for (const args of [
    [file, strict, "--mint", mint],
    [file, strict, "--checkpoint", pin],
    [...gate, strict],
    [...gate, "--mint", mint],
    [...gate, "--checkpoint", pin],
    [...gate, "--key", initial, "--key", initial],
    [...gate, "--creator", creator, "--creator", creator],
    [...gate.slice(0, -1), "--require-unchanged=false"],
    [...gate, ...save],
    [...save, ...gate],
    [...gate, `--save-checkpoint=${pin}`],
    [file, strict, "--mint", mint, ...save],
  ])
    reject(
      t,
      { args },
      "Invalid arguments. See node cli/project-history.mjs --help.",
      2,
    );
});
