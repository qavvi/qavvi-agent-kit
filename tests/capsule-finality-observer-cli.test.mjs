import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { encodeFinalityFrame } from "qavvi-agent-kit/solana/finality";
const fixture = (name) =>
  fileURLToPath(
    new URL(
      "../examples/solana/finality-demo/" + name + ".json",
      import.meta.url,
    ),
  );
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const { epochs, proofs } = read(fixture("bundle"));
const { slot, blockId } = read(fixture("target"));
const frames = proofs.flatMap((row) =>
  row.chunks.map((c) => encodeFinalityFrame(Buffer.from(c, "base64"))),
);
const digest = (name) =>
  createHash("sha256").update(readFileSync(name)).digest("hex");
const cli = (name) =>
  fileURLToPath(new URL("../cli/" + name + "-finality.mjs", import.meta.url));
function run(cwd, args, input = Buffer.alloc(0), name = "observe") {
  return spawnSync(process.execPath, [cli(name), ...args], {
    input,
    cwd,
    encoding: "utf8",
    timeout: 25000,
  });
}
function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-capture-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "epochs.json"), JSON.stringify(epochs));
  return dir;
}
const flags = ["--trust", fixture("trust"), "--epochs", "epochs.json"];
const target = ["--slot", slot, "--block-id", blockId];
test("CLI demo rechecks a partial quorum from disk and verifies after one late vote", (t) => {
  const cwd = directory(t);
  const result = run(cwd, ["--demo"]);
  assert.equal(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  assert.equal(data.source, "synthetic-demo");
  assert.equal(data.networkActivationVerified, false);
  assert.equal(data.beforeRestart.state, "waiting-for-epoch");
  assert.equal(data.afterRestart.votesReverified, 5);
  assert.equal(data.afterRestart.missingEpoch, "11");
  assert.equal(data.afterLateVote.bundleReplay.slot, slot);
  assert.equal(
    data.afterLateVote.bundleReplay.transactionInclusionVerified,
    false,
  );
});
test("separate processes resume from an independent pin, export only after continuity and recheck offline", (t) => {
  const cwd = directory(t);
  const first = [
    "--input",
    "-",
    "--save",
    "first.json",
    ...flags,
    ...target,
    "--export",
    "proof.json",
  ];
  const result = run(cwd, first, Buffer.concat(frames.slice(0, -3)));
  assert.equal(result.status, 2, result.stderr);
  const state = JSON.parse(result.stdout);
  assert.equal(state.missingEpoch, "11");
  assert.equal(state.target.state, "waiting-for-epoch");
  assert.equal(state.checkpointSha256, digest(join(cwd, "first.json")));
  assert.ok(!existsSync(join(cwd, "proof.json")));
  writeFileSync(
    join(cwd, "late.capture"),
    Buffer.concat(frames.slice(-3).reverse()),
  );
  const second = [
    "--input",
    "late.capture",
    "--save",
    "second.json",
    ...flags,
    ...target,
    "--export",
    "proof.json",
    "--resume",
    "first.json",
    "--sha256",
  ];
  const rollback = run(cwd, [...second, "0".repeat(64)]);
  assert.equal(rollback.status, 1);
  assert.ok(!existsSync(join(cwd, "second.json")));
  const success = run(cwd, [...second, state.checkpointSha256]);
  assert.equal(success.status, 0, success.stderr);
  const done = JSON.parse(success.stdout);
  assert.equal(done.target.state, "verified");
  assert.equal(done.lastVerified.slot, slot);
  assert.equal(done.voteCount, 6);
  assert.equal(done.bundleSha256, digest(join(cwd, "proof.json")));
  const check = run(
    cwd,
    ["--trust", fixture("trust"), "--proof", "proof.json", ...target],
    undefined,
    "verify",
  );
  assert.equal(check.status, 0, check.stderr);
  assert.equal(JSON.parse(check.stdout).transactionInclusionVerified, false);
  assert.equal(run(cwd, first, Buffer.concat(frames)).status, 1);
  assert.equal(digest(join(cwd, "first.json")), state.checkpointSha256);
});
test("CLI fails on malformed captures and ambiguous inputs without publishing a proof", (t) => {
  const cwd = directory(t);
  const base = [...flags, "--input", "-", "--save", "state.json"];
  for (const extra of [
    ["--demo"],
    ["--export", "proof.json"],
    ["--slot", "1"],
    ["--resume", "file"],
    ["--sha256", "0".repeat(64)],
    ["--save", "other.json"],
    ["--invalid", "abc"],
  ]) {
    const result = run(cwd, [...base, ...extra]);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
  }
  const partial = run(
    cwd,
    [...base, ...target, "--export", "proof.json"],
    Buffer.concat([...frames, Buffer.of(0x50)]),
  );
  assert.equal(partial.status, 1);
  assert.match(partial.stderr, /Truncated/);
  assert.equal(partial.stdout, "");
  assert.ok(!existsSync(join(cwd, "state.json")));
  assert.ok(!existsSync(join(cwd, "proof.json")));
});
test("CLI distinguishes unrelated blocks without granting a verified result", (t) => {
  const cwd = directory(t);
  const result = run(
    cwd,
    [
      ...flags,
      "--input",
      "-",
      "--save",
      "state.json",
      "--slot",
      slot,
      "--block-id",
      proofs[0].blockId,
      "--export",
      "proof.json",
    ],
    Buffer.concat(frames),
  );
  assert.equal(result.status, 2, result.stderr);
  assert.equal(JSON.parse(result.stdout).target.state, "different-block");
  assert.ok(!existsSync(join(cwd, "proof.json")));
});

test("an explicit slot list limits storage without bypassing a missing epoch", (t) => {
  const cwd = directory(t);
  const output = run(
    cwd,
    [
      ...flags,
      "--input",
      "-",
      "--save",
      "partial.json",
      "--slots",
      "1050,1250",
      ...target,
      "--export",
      "proof.json",
    ],
    Buffer.concat(frames),
  );
  assert.equal(output.status, 2, output.stderr);
  const status = JSON.parse(output.stdout);
  assert.equal(status.filtered, 6);
  assert.equal(status.voteCount, 4);
  assert.equal(status.target.state, "waiting-for-epoch");
  assert.ok(!existsSync(join(cwd, "proof.json")));
});
