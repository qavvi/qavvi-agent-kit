import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const history = resolve("tests/fixtures/project-history.json");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const { mint, rows } = json(history);
const alternate = json("tests/fixtures/project-alternate.json");
const creator = "79VdAaPM8vmaixKaKepe5QY1k9KjjQiAxT7X4U4vUYox";
const key = "1a4300c58ce4db788a717b5d171690b591ad19c2a1881268da1d0ed8f9572716";
const pinned = ["--mint", mint, "--creator", creator, "--key", key];

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function run(args, status = 0) {
  const result = spawnSync(
    process.execPath,
    ["cli/project-history.mjs", ...args],
    {
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.ifError(result.error);
  assert.equal(result.status, status, result.stderr);
  return result;
}

function report(args, status = 0) {
  const { stdout, stderr } = run(args, status);
  assert.equal(stderr, "");
  assert.doesNotMatch(
    stdout,
    /Northstar Fixture|Our website has moved|Café|walletSignature|publicKey|northstar\.example/,
  );
  return JSON.parse(stdout);
}

function reject(args, status = 1) {
  const { stdout, stderr } = run(args, status);
  assert.equal(stdout, "");
  assert.match(stderr, /^(Invalid arguments\.|Could not )/);
  assert.doesNotMatch(stderr, /private|SyntaxError|Error:|\.json|\n.+/);
}

test("project history help describes offline verification and all pins", () => {
  const help = report(["--help"]);
  assert.match(help.scope, /offline/);
  assert.match(help.checkpoint, /conflictFields/);
  for (const option of [
    "--mint",
    "--creator",
    "--key",
    "--checkpoint",
    "--save-checkpoint",
  ])
    assert.ok(help.usage.includes(option));
});

test("project history checkpoints advance only when requested and never replace existing files", (t) => {
  const dir = scratch(t);
  const prefix = join(dir, "prefix.json");
  const first = join(dir, "first.json");
  const second = join(dir, "second.json");
  writeFileSync(prefix, JSON.stringify({ mint, rows: [rows[0]] }, null, 2));
  const baseline = report([prefix, ...pinned, "--save-checkpoint", first]);
  assert.equal(baseline.status, "baseline");
  assert.deepEqual(json(first), baseline.checkpoint);
  assert.equal(statSync(first).mode & 0o077, 0);
  const compare = [...pinned, "--checkpoint", first];
  assert.equal(report([prefix, ...compare]).status, "unchanged");
  const advanced = report([history, ...compare]);
  assert.equal(advanced.status, "advanced");
  assert.deepEqual(
    advanced.changes.map(({ kind }) => kind),
    ["update", "rotation", "update", "treasury"],
  );
  assert.equal(advanced.changes[0].linkChanged, true);
  assert.equal(advanced.changes.at(-1).lamports, "25000");
  assert.equal(advanced.changes.at(-1).feeLamports, "5000");
  assert.equal(advanced.changes.at(-1).settled, null);
  assert.deepEqual(readdirSync(dir).sort(), ["first.json", "prefix.json"]);
  assert.deepEqual(json(first), baseline.checkpoint);
  assert.deepEqual(
    report([history, ...compare, "--save-checkpoint", second]),
    advanced,
  );
  assert.deepEqual(json(second), advanced.checkpoint);
  assert.equal(
    report([history, "--mint", mint, "--checkpoint", second]).status,
    "unchanged",
  );
  reject([history, ...compare, "--save-checkpoint", first]);
  assert.deepEqual(json(first), baseline.checkpoint);
});

test("the CLI rejects a one-lamport fee edit without returning or saving a checkpoint", (t) => {
  const dir = scratch(t);
  const file = join(dir, "candidate.json");
  const saved = join(dir, "saved.json");
  const next = join(dir, "new.json");
  writeFileSync(file, JSON.stringify({ mint, rows: rows.slice(0, 4) }));
  report([file, ...pinned, "--save-checkpoint", saved]);
  const original = readFileSync(saved);
  const edited = json(history);
  edited.rows[4].record.payload.feeLamports = "5001";
  writeFileSync(file, JSON.stringify(edited));
  const args = [file, ...pinned, "--checkpoint", saved];
  reject([...args, "--save-checkpoint", next]);
  reject([...args, "--require-unchanged"]);
  assert.deepEqual(readFileSync(saved), original);
  assert.ok(!existsSync(next));
});

test("shorter and diverged histories exit nonzero and never yield a replacement checkpoint", (t) => {
  const dir = scratch(t);
  const first = join(dir, "first.json");
  const pin = join(dir, "pin.json");
  const attempted = join(dir, "replacement.json");
  writeFileSync(first, JSON.stringify({ mint, rows: rows.slice(0, 2) }));
  const baseline = report([first, "--mint", mint, "--save-checkpoint", pin]);
  for (const [status, records] of [
    ["shorter", [rows[0]]],
    ["diverged", [rows[0], alternate]],
  ]) {
    writeFileSync(first, JSON.stringify({ mint, rows: records }));
    const result = report(
      [first, ...pinned, "--checkpoint", pin, "--save-checkpoint", attempted],
      1,
    );
    assert.equal(result.status, status);
    if (status === "diverged")
      assert.deepEqual(result.conflictFields, ["headHash"]);
    else assert.ok(!Object.hasOwn(result, "conflictFields"));
    assert.equal(result.checkpoint, null);
    assert.deepEqual(result.changes, []);
    assert.ok(!existsSync(attempted));
    assert.deepEqual(json(pin), baseline.checkpoint);
  }
});

test("the CLI names conflicting checkpoint fields without disclosing their saved values", (t) => {
  const dir = scratch(t);
  const pin = join(dir, "pin.json");
  const attempted = join(dir, "new.json");
  const { checkpoint } = report([history, ...pinned]);
  const edited = {
    ...checkpoint,
    initialFingerprint: "b".repeat(64),
    firstHash: "a".repeat(64),
    activeFingerprint: "c".repeat(64),
  };
  const original = JSON.stringify(edited);
  writeFileSync(pin, original);
  const args = [history, "--mint", mint, "--checkpoint", pin];
  const result = report([...args, "--save-checkpoint", attempted], 1);
  assert.equal(result.status, "diverged");
  assert.deepEqual(result.conflictFields, [
    "firstHash",
    "initialFingerprint",
    "activeFingerprint",
  ]);
  assert.doesNotMatch(JSON.stringify(result), /a{64}|b{64}|c{64}/);
  assert.equal(result.checkpoint, null);
  const strict = report([...args, "--require-unchanged"], 1);
  assert.equal(strict.allowed, false);
  assert.ok(!Object.hasOwn(strict, "conflictFields"));
  reject([...args, "--key", key]);
  assert.equal(readFileSync(pin, "utf8"), original);
  assert.ok(!existsSync(attempted));
});

test("project history requires one file and one mint and rejects omitted, duplicate or unknown options", () => {
  for (const args of [
    [history],
    ["--mint", mint],
    [history, history, "--mint", mint],
    [history, "--mint", creator, "--mint", mint],
    [history, ...pinned, "--checkpoint"],
    [history, ...pinned, "--key="],
    [history, ...pinned, "--private"],
  ])
    reject(args, 2);
});

test("mismatched external pins cannot be replaced by claims from the file", (t) => {
  const output = join(scratch(t), "private-output.json");
  for (const pins of [
    ["--mint", creator],
    ["--mint", mint, "--creator", mint],
    ["--mint", mint, "--key", rows[2].record.payload.nextFingerprint],
  ]) {
    reject([history, ...pins, "--save-checkpoint", output]);
    assert.ok(!existsSync(output));
  }
});

test("project history rejects unsafe files and ambiguous JSON without echoing input or file paths", (t) => {
  const dir = scratch(t);
  const file = join(dir, "private-input.json");
  const out = join(dir, "private-output.json");
  const args = [file, "--mint", mint, "--save-checkpoint", out];
  reject(args);
  reject(args.with(0, dir));
  symlinkSync(history, file);
  reject(args);
  rmSync(file);
  const text = JSON.stringify({ mint, rows: [rows[0]] });
  for (const input of [
    '{"private-value":',
    Buffer.concat([
      Buffer.from('{"snapshot":"'),
      Buffer.from([0xff]),
      Buffer.from('",' + text.slice(1)),
    ]),
    "\ufeff" + text,
    text.replace('"seq":0', '"seq":1,"seq":0'),
    text.replace('"seq":0', '"seq":0.0'),
    text.replace("Northstar Fixture", "private-name"),
  ]) {
    writeFileSync(file, input);
    reject(args);
  }
  const maxBytes = 32 * 1024 * 1024;
  writeFileSync(file, text.padEnd(maxBytes + 1));
  reject(args);
  assert.ok(!existsSync(out));
  truncateSync(file, maxBytes);
  assert.equal(report(args).status, "baseline");
});

test("missing, null, malformed and oversized checkpoints never fall back to a baseline", (t) => {
  const dir = scratch(t);
  const file = join(dir, "private-checkpoint.json");
  const out = join(dir, "private-output.json");
  const args = [
    history,
    ...pinned,
    "--checkpoint",
    file,
    "--save-checkpoint",
    out,
  ];
  reject(args);
  const { checkpoint } = report([history, ...pinned]);
  const encoded = JSON.stringify(checkpoint);
  for (const input of ["null", '{"private":1}', encoded.padEnd(4097)]) {
    writeFileSync(file, input);
    reject(args);
  }
  assert.ok(!existsSync(out));
  writeFileSync(file, encoded.padEnd(4096));
  const link = join(dir, "private-link.json");
  symlinkSync(file, link);
  reject(args.with(args.indexOf(file), link));
  reject([history, ...pinned, "--save-checkpoint", link]);
  assert.equal(readFileSync(file, "utf8"), encoded.padEnd(4096));
  assert.equal(report(args).status, "unchanged");
  assert.deepEqual(json(out), checkpoint);
});
