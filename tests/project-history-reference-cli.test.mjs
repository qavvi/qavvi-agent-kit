import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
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

// Pin the original independently of the verifier and the candidate.
const mint = "DKEDqRYTfbUCgpDoEDUMQCkDgKU2AzsviAKe9LLksGEf";
const tip = {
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
const second = {
  ...tip,
  sequence: 1,
  headHash: "400de7405dcac9608d7f235c8ab8751155061a147e041b53bff8a03024d04ba5",
  activeFingerprint: tip.initialFingerprint,
};
const alternate = {
  ...second,
  headHash: "a553ea124fb1bdebbed8e3946ab5ed1ed1ea493468e40b98a5d365cc153a723d",
};
const prefix = { mint, rows: rows.slice(0, 2) };
const fork = { mint, rows: [rows[0], fixture("alternate")] };
const candidate = "private-candidate.json";
const reference = "private-original.json";
const pin = "private-pin.json";
const args = [
  candidate,
  "--mint",
  mint,
  "--checkpoint",
  pin,
  "--reference",
  reference,
];

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "qavvi-history-reference-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (name) => join(cwd, name);
  const write = (name, data) =>
    writeFileSync(path(name), JSON.stringify(data, null, 2));
  write(reference, history);
  write(candidate, history);
  write(pin, tip);
  function files() {
    return readdirSync(cwd)
      .sort()
      .map((name) => {
        const { ino, size, ctimeNs, mtimeNs } = lstatSync(path(name), {
          bigint: true,
        });
        return [name, ino, size, ctimeNs, mtimeNs];
      });
  }
  function run(argv, exit, message = "") {
    const before = files();
    const result = spawnSync(process.execPath, [cli, ...argv], {
      cwd,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.ifError(result.error);
    assert.deepEqual(files(), before);
    assert.equal(result.status, exit, result.stderr);
    assert.equal(result.stderr, message ? message + "\n" : "");
    if (message) {
      assert.equal(result.stdout, "");
      return;
    }
    const report = JSON.parse(result.stdout);
    assert.equal(result.stdout, JSON.stringify(report) + "\n");
    assert.ok(
      Buffer.byteLength(result.stdout) <= (report.launchClaims ? 640 : 384),
    );
    return report;
  }
  return { path, write, run };
}

test("only an unchanged signed reference exits zero and no comparison returns a replacement pin", (t) => {
  const { run, write } = setup(t);
  const metadata = { snapshot: { text: "\n::error::private" } };
  for (const [original, checkpoint, next, status, sharedRecords, hashes] of [
    [{ ...history, ...metadata }, tip, history, "unchanged", 5],
    [prefix, second, history, "advanced", 2],
    [history, tip, prefix, "shorter", 2],
    [history, tip, fork, "diverged", 1, [second.headHash, alternate.headHash]],
    [
      fork,
      alternate,
      history,
      "diverged",
      1,
      [alternate.headHash, second.headHash],
    ],
    [
      prefix,
      second,
      fork,
      "diverged",
      1,
      [second.headHash, alternate.headHash],
    ],
  ]) {
    write(reference, original);
    write(pin, checkpoint);
    write(candidate, next);
    const unchanged = status === "unchanged";
    const argv = unchanged
      ? [...args, "--creator", tip.creator, "--key", tip.initialFingerprint]
      : args;
    assert.deepEqual(run(argv, unchanged ? 0 : 1), {
      status,
      referenceRecords: original.rows.length,
      candidateRecords: next.rows.length,
      sharedRecords,
      firstDifference: hashes
        ? { sequence: 1, referenceHash: hashes[0], candidateHash: hashes[1] }
        : null,
      chainStateVerified: false,
      completenessVerified: false,
    });
  }
});

test("a trusted checkpoint must match the exact reference tip and all supplied pins", (t) => {
  const { run, write } = setup(t);
  const failure =
    "Could not verify the project history against the supplied pins.";
  for (const argv of [
    args.with(2, tip.creator),
    [...args, "--creator", mint],
    [...args, "--key", tip.activeFingerprint],
  ])
    run(argv, 1, failure);

  for (const [original, checkpoint] of [
    [history, second],
    [prefix, tip],
    [fork, second],
    [history, { ...tip, activeFingerprint: tip.initialFingerprint }],
    [fixture("qavvi"), tip],
    [{ ...history, more: true }, tip],
  ]) {
    write(reference, original);
    write(pin, checkpoint);
    run(args, 1, failure);
  }
});

test("invalid signed data after a fork prevents even a partial comparison", (t) => {
  const { run, write } = setup(t);
  const tampered = structuredClone(history);
  tampered.rows.at(-1).record.walletSignature = "\n::error::private";
  for (const [original, checkpoint, next] of [
    [tampered, tip, fork],
    [fork, alternate, tampered],
  ]) {
    write(reference, original);
    write(pin, checkpoint);
    write(candidate, next);
    run(
      args,
      1,
      "Could not verify the project history against the supplied pins.",
    );
  }
});

test("reference mode uses bounded regular files and rejects ambiguous JSON without leaking paths or content", (t) => {
  const { run, path } = setup(t);
  const failure = "Could not read the local reference history.";
  run(args.with(-1, "private-missing.json"), 1, failure);
  run(args.with(-1, "."), 1, failure);
  symlinkSync(reference, path("private-link.json"));
  run(args.with(-1, "private-link.json"), 1, failure);
  const text = JSON.stringify(history);
  for (const invalid of [
    '{"private":',
    text.replace('"seq":0', '"seq":1,"seq":0'),
    Buffer.concat([Buffer.from(text), Buffer.from([0xff])]),
  ]) {
    writeFileSync(path(reference), invalid);
    run(args, 1, failure);
  }
  truncateSync(path(reference), 32 * 1024 * 1024 + 1);
  run(args, 1, failure);
  writeFileSync(path(reference), text);
  run(
    args.with(0, "private-missing.json"),
    1,
    "Could not read the local project history.",
  );
  run(
    args.with(4, "private-missing.json"),
    1,
    "Could not read the local checkpoint.",
  );
});

test("reference mode requires explicit, unambiguous inputs and forbids saving and CI mode", (t) => {
  const { run } = setup(t);
  const save = ["--save-checkpoint", "private-output.json"];
  for (const argv of [
    args.slice(1),
    args.slice(0, -1),
    [candidate, "--mint", mint, "--reference", reference],
    [candidate, "--checkpoint", pin, "--reference", reference],
    [...args, candidate],
    [...args, "--reference", reference],
    [...args, "--mint", mint],
    [...args, "--checkpoint", pin],
    args.with(0, " "),
    args.with(2, " "),
    args.with(4, "\t"),
    args.with(-1, "  "),
    [...args.slice(0, -2), "--reference="],
    [...args, "--key", " "],
    [...args, "--creator", ""],
    [...args, "--private"],
    [...args, ...save],
    [...save, ...args],
    [...args, "--require-unchanged"],
    ["--require-unchanged", ...args],
  ])
    run(argv, 2, "Invalid arguments. See node cli/project-history.mjs --help.");
});

test("reference prints only bounded launch claims and leaves the signed-only CI decision intact", (t) => {
  const { run, write } = setup(t);
  const original = fixture("mainnet-observation").export;
  const argv = args.with(2, original.mint);
  const key =
    "763d84f40b3af3a02961aaacf5aee6a63acbe2742d9fd83b5a13b3d0c0a9a608";
  const hash =
    "fd78be75a6e336d669cd51a1b5af550238ce79bda1e07c163ffe16d61532ffa6";
  write(pin, {
    format: tip.format,
    mint: original.mint,
    creator: "HzCDX3fjoHh2sQjJ5nBUA5Q62TKnJMKGaDKh8eRS8npz",
    initialFingerprint: key,
    activeFingerprint: key,
    firstHash: hash,
    headHash: hash,
    sequence: 0,
  });
  write(reference, original);
  const next = structuredClone(original);
  const execution = next.rows[0].proof.execution;
  execution.slot = Number.MAX_SAFE_INTEGER;
  execution.meta.fee = 1;
  execution.meta.logMessages = ["\n::error::private", "https://example.org"];
  write(candidate, next);
  assert.deepEqual(run(argv, 0), {
    status: "unchanged",
    referenceRecords: 1,
    candidateRecords: 1,
    sharedRecords: 1,
    firstDifference: null,
    launchClaims: {
      reference: { slot: 485011906, feeLamports: 10000 },
      candidate: { slot: Number.MAX_SAFE_INTEGER, feeLamports: 1 },
      slotChanged: true,
      feeChanged: true,
      executionVerified: false,
    },
    chainStateVerified: false,
    completenessVerified: false,
  });
  assert.deepEqual(run([...argv.slice(0, -2), "--require-unchanged"], 0), {
    status: "unchanged",
    allowed: true,
    records: 1,
    pinnedRecords: 1,
    changes: { updates: 0, linkChanges: 0, rotations: 0, treasuryApprovals: 0 },
  });
  execution.meta.fee = "private";
  write(candidate, next);
  run(
    argv,
    1,
    "Could not verify the project history against the supplied pins.",
  );
});

test("reference shows sponsored balance differences without amounts or pin changes", (t) => {
  const { run, write } = setup(t);
  const original = fixture("launch-profiles").find(
    ({ rows }) =>
      rows[0].record.payload.sponsor && rows[0].proof.execution.version === 0,
  );
  const argv = args.with(2, original.mint);
  const key =
    "91bff14c880a01efa556b5a1f3d89b53cf51a39cad14b0960fa967e3496efc8c";
  const hash =
    "5af1e581f6702c7f0a09c41090161ae3891b0b0dc02d1476fc9fc5bcb91c478d";
  write(pin, {
    format: tip.format,
    mint: original.mint,
    creator: "7Y4xSqUZ1cwjABxU31xs55AYBiMZcb5uATEmBf57gpv7",
    initialFingerprint: key,
    activeFingerprint: key,
    firstHash: hash,
    headHash: hash,
    sequence: 0,
  });
  write(reference, original);
  const next = structuredClone(original);
  const { slot, meta } = next.rows[0].proof.execution;
  meta.postBalances[2]++;
  meta.postBalances[3]--;
  write(candidate, next);
  const claim = { slot, feeLamports: meta.fee };
  assert.deepEqual(run(argv, 0), {
    status: "unchanged",
    referenceRecords: 1,
    candidateRecords: 1,
    sharedRecords: 1,
    firstDifference: null,
    launchClaims: {
      reference: claim,
      candidate: claim,
      slotChanged: false,
      feeChanged: false,
      sponsoredBalances: { preChanged: false, postChanged: true },
      executionVerified: false,
    },
    chainStateVerified: false,
    completenessVerified: false,
  });
  const gate = run([...argv.slice(0, -2), "--require-unchanged"], 0);
  assert.equal(gate.allowed, true);
  assert.equal(Object.hasOwn(gate, "launchClaims"), false);
});
