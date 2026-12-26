import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { verifyProjectHistory } from "qavvi-agent-kit/solana/project-history";

const action = resolve("actions/project-history");
const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const history = read("tests/fixtures/project-history.json");
const pin = JSON.stringify({
  format: "qavvi.project-checkpoint.v1",
  mint: "DKEDqRYTfbUCgpDoEDUMQCkDgKU2AzsviAKe9LLksGEf",
  creator: "79VdAaPM8vmaixKaKepe5QY1k9KjjQiAxT7X4U4vUYox",
  initialFingerprint:
    "1a4300c58ce4db788a717b5d171690b591ad19c2a1881268da1d0ed8f9572716",
  firstHash: "7b045966d9c77a4500ecde7245fa758c5cc1b82fa8a8d178313c5ff26216d2ab",
  sequence: 0,
  headHash: "7b045966d9c77a4500ecde7245fa758c5cc1b82fa8a8d178313c5ff26216d2ab",
  activeFingerprint:
    "1a4300c58ce4db788a717b5d171690b591ad19c2a1881268da1d0ed8f9572716",
});

test("the action installs a locked subset of the Agent Kit dependencies", () => {
  const kit = read("package-lock.json").packages;
  const subset = read(join(action, "package-lock.json")).packages;
  for (const [name, pkg] of Object.entries(subset)) {
    if (!name) continue;
    assert.ok(pkg.integrity && pkg.resolved);
    assert.equal(pkg.integrity, kit[name]?.integrity, name);
    assert.equal(pkg.resolved, kit[name]?.resolved, name);
  }
});

function runner(t, candidate = history, snapshot) {
  const root = mkdtempSync(join(tmpdir(), "qavvi runner "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "candidate checkout");
  const temp = join(root, "runner temp");
  mkdirSync(workspace);
  mkdirSync(temp);
  writeFileSync(
    join(workspace, "project-history.json"),
    JSON.stringify(candidate),
  );
  writeFileSync(join(workspace, "approved.json"), pin);
  writeFileSync(join(workspace, ".npmrc"), "ignore-scripts=false\n");
  symlinkSync("project-history.json", join(workspace, "linked.json"));
  if (snapshot) {
    writeFileSync(join(workspace, "accounts.json"), snapshot);
    symlinkSync("accounts.json", join(workspace, "alias.json"));
    linkSync(
      join(workspace, "project-history.json"),
      join(workspace, "same.json"),
    );
  }
  const files = readdirSync(workspace);

  // Unit tests never install packages. CI separately runs the actual composite
  // action with its real npm lockfile on both public records.
  writeFileSync(
    join(root, "npm"),
    `#!/bin/sh
set -eu
test "$*" = "ci --ignore-scripts --no-audit --no-fund --silent"
test "$PWD" != "$GITHUB_WORKSPACE"
test ! -e .npmrc
test -f package-lock.json
test -f cli/project-history.mjs
test -z "\${PROJECT_CHECKPOINT:-}"
ln -s "$TRUSTED_MODULES" node_modules
`,
    { mode: 0o700 },
  );
  return (overrides = {}) => {
    const result = spawnSync("bash", [join(action, "check.sh")], {
      timeout: 15000,
      cwd: workspace,
      encoding: "utf8",
      env: {
        PATH: root + ":" + process.env.PATH,
        TRUSTED_MODULES: resolve("node_modules"),
        RUNNER_TEMP: temp,
        GITHUB_ACTION_PATH: action,
        GITHUB_WORKSPACE: workspace,
        PROJECT_HISTORY: "project-history.json",
        PROJECT_MINT: JSON.parse(pin).mint,
        PROJECT_CHECKPOINT: pin,
        ...overrides,
      },
    });
    assert.ifError(result.error);
    assert.deepEqual(readdirSync(temp), []);
    assert.deepEqual(readdirSync(workspace), files);
    assert.equal(readFileSync(join(workspace, "approved.json"), "utf8"), pin);
    assert.deepEqual(read(join(workspace, "project-history.json")), candidate);
    if (snapshot)
      assert.deepEqual(
        readFileSync(join(workspace, "accounts.json")),
        snapshot,
      );
    return result;
  };
}

test("the action propagates review failures and cannot learn a pin from the checkout", (t) => {
  const run = runner(t);
  const advanced = run();
  assert.equal(advanced.status, 1, advanced.stderr);
  assert.equal(JSON.parse(advanced.stdout).status, "advanced");
  for (const options of [
    { PROJECT_CHECKPOINT: "" },
    { PROJECT_CHECKPOINT: "approved.json" },
    { PROJECT_CHECKPOINT: "::warning::untrusted" },
    { PROJECT_CHECKPOINT: "x".repeat(4097) },
    { PROJECT_MINT: "" },
    { PROJECT_MINT: "--save-checkpoint" },
    { PROJECT_HISTORY: "../untrusted.json" },
    { PROJECT_HISTORY: "/tmp/untrusted.json" },
    { PROJECT_HISTORY: "nested/untrusted.json" },
    { PROJECT_HISTORY: "linked.json" },
    { PROJECT_HISTORY: "absent.json" },
  ]) {
    const result = run(options);
    assert.ok([1, 2].includes(result.status));
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /untrusted|\.json|::|runner temp/);
  }
});

const direct = read("tests/fixtures/project-qavvi.json");
const shared = read("tests/fixtures/project-mainnet-observation.json").export;
const archive = (name) =>
  readFileSync("tests/fixtures/project-authority-" + name + ".json");
const sha = (data) => createHash("sha256").update(data).digest("hex");
function split(t, candidate = shared, snapshot = archive("shared")) {
  const run = runner(t, candidate, snapshot);
  const mint = candidate.mint;
  const { checkpoint } = verifyProjectHistory(candidate, {
    expectedMint: mint,
  });
  const env = {
    PROJECT_MINT: mint,
    PROJECT_CHECKPOINT: JSON.stringify(checkpoint),
    PROJECT_POLICY: "signed-split",
    PROJECT_AUTHORITY_FILE: "accounts.json",
    PROJECT_AUTHORITY_SHA256: sha(snapshot),
    PROJECT_MINIMUM_SLOT: "485596323",
  };
  return (overrides = {}) => run({ ...env, ...overrides });
}

test("signed-split checks the allocation even when history alone would pass", (t) => {
  const allowed = split(t)();
  assert.equal(allowed.status, 0, allowed.stderr);
  const report = JSON.parse(allowed.stdout);
  assert.equal(report.policy, "signed-split");
  assert.equal(report.allowed, true);
  assert.equal(report.signedSplitStatus, "match");
  assert.equal(report.status, "unavailable");
  assert.equal(report.reason, "admin-revoked");
  assert.equal(report.currentAuthorityVerified, false);
  assert.equal(report.settlementVerified, false);
  const run = split(t, direct, archive("direct"));
  const denied = run();
  assert.equal(denied.status, 1, denied.stderr);
  assert.equal(JSON.parse(denied.stdout).signedSplitStatus, "not-declared");
  assert.equal(JSON.parse(denied.stdout).allowed, false);
  const historyOnly = run({
    PROJECT_POLICY: "history",
    PROJECT_AUTHORITY_FILE: "",
    PROJECT_AUTHORITY_SHA256: "",
    PROJECT_MINIMUM_SLOT: "",
  });
  assert.equal(historyOnly.status, 0, historyOnly.stderr);
  const original = JSON.parse(historyOnly.stdout);
  assert.equal(original.status, "unchanged");
  assert.equal(original.allowed, true);
  assert.ok(!Object.hasOwn(original, "policy"));
});

function reject(result, code) {
  assert.equal(result.status, code, result.stderr);
  assert.equal(result.stdout, "");
  assert.doesNotMatch(result.stderr, /untrusted|\.json|::|runner temp/);
}

test("unknown and incomplete policies never fall back to history", (t) => {
  const run = split(t);
  for (let mask = 0; mask < 8; mask++) {
    const fields = {
      PROJECT_AUTHORITY_FILE: mask & 1 ? "accounts.json" : "",
      PROJECT_AUTHORITY_SHA256: mask & 2 ? sha(archive("shared")) : "",
      PROJECT_MINIMUM_SLOT: mask & 4 ? "485596323" : "",
    };
    if (mask !== 7) reject(run(fields), 2);
    if (mask !== 0) reject(run({ ...fields, PROJECT_POLICY: "history" }), 2);
    reject(run({ ...fields, PROJECT_POLICY: "" }), 2);
  }
  for (const bad of [
    { PROJECT_POLICY: "::warning::untrusted" },
    { PROJECT_POLICY: "signed-split\nhistory" },
    { PROJECT_POLICY: "history " },
    { PROJECT_CHECKPOINT: "" },
    { PROJECT_MINT: "" },
    { PROJECT_AUTHORITY_SHA256: "A".repeat(64) },
    { PROJECT_AUTHORITY_SHA256: "0".repeat(63) },
    { PROJECT_MINIMUM_SLOT: "0" },
    { PROJECT_MINIMUM_SLOT: "0001" },
    { PROJECT_MINIMUM_SLOT: "1e8" },
    { PROJECT_MINIMUM_SLOT: "9007199254740992" },
    { PROJECT_MINIMUM_SLOT: "123\n::warning::untrusted" },
    { PROJECT_AUTHORITY_FILE: "--save-checkpoint" },
    { PROJECT_AUTHORITY_FILE: "../untrusted.json" },
    { PROJECT_AUTHORITY_FILE: "nested/untrusted.json" },
    { PROJECT_AUTHORITY_FILE: "x.json\n::warning::untrusted" },
  ])
    reject(run(bad), 2);
});

test("the action binds both root files to protected inputs and fails on stale data", (t) => {
  const run = split(t);
  for (const name of [
    "project-history.json",
    "alias.json",
    "same.json",
    "missing.json",
  ])
    reject(run({ PROJECT_AUTHORITY_FILE: name }), 1);
  for (const bad of [
    { PROJECT_HISTORY: "linked.json" },
    { PROJECT_MINIMUM_SLOT: "485596324" },
    { PROJECT_AUTHORITY_SHA256: sha(archive("direct")) },
    { PROJECT_CHECKPOINT: pin },
    { PROJECT_MINT: direct.mint },
  ])
    reject(run(bad), 1);
  const bytes = archive("shared");
  const newline = split(t, shared, Buffer.concat([bytes, Buffer.from("\n")]));
  reject(newline({ PROJECT_AUTHORITY_SHA256: sha(bytes) }), 1);
});

test("a valid digest cannot promote a detached or altered fee allocation", (t) => {
  for (const index of [0, 1]) {
    const sample = JSON.parse(archive("shared"));
    const data = sample.accounts.value[index].data;
    const bytes = Buffer.from(data[0], "base64");
    if (index === 0) bytes.set(Buffer.alloc(32, 1), 49);
    else {
      bytes.writeUInt16LE(8999, 112);
      bytes.writeUInt16LE(1001, 146);
    }
    data[0] = bytes.toString("base64");
    const result = split(t, shared, Buffer.from(JSON.stringify(sample)))();
    assert.equal(result.status, 1, result.stderr);
    const decision = JSON.parse(result.stdout);
    assert.equal(decision.policy, "signed-split");
    assert.equal(decision.signedSplitStatus, "mismatch");
    assert.equal(decision.allowed, false);
  }
});
