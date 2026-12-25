import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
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

function runner(t) {
  const root = mkdtempSync(join(tmpdir(), "qavvi runner "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "candidate checkout");
  const temp = join(root, "runner temp");
  mkdirSync(workspace);
  mkdirSync(temp);
  writeFileSync(
    join(workspace, "project-history.json"),
    JSON.stringify(history),
  );
  writeFileSync(join(workspace, "approved.json"), pin);
  writeFileSync(join(workspace, ".npmrc"), "ignore-scripts=false\n");
  symlinkSync("project-history.json", join(workspace, "linked.json"));
  const files = readdirSync(workspace);

  // Unit tests never install packages. CI separately runs the actual composite
  // action with its real npm lockfile on a public registration.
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
