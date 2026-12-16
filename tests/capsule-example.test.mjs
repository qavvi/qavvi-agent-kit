import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = (name) =>
  fileURLToPath(new URL("../cli/" + name + ".mjs", import.meta.url));
const offline =
  "data:text/javascript," +
  encodeURIComponent(`
  import { Socket } from "node:net";
  globalThis.fetch = Socket.prototype.connect = () => process.exit(91);
`);

async function setup(t) {
  const cwd = await mkdtemp(join(tmpdir(), "qavvi-swap-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const run = (name, ...args) =>
    spawnSync(process.execPath, ["--import", offline, cli(name), ...args], {
      cwd,
      encoding: "utf8",
    });
  const create = (...args) => run("capsule-example", ...args);
  const verify = (name, pin, file) =>
    run(
      "verify-solana-capsule",
      join(name, "review.json"),
      "--pin",
      pin,
      "--message",
      join(name, file),
    );
  return { create, verify, cwd };
}

function fingerprint(result) {
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  const match = /^Worker pin: ([a-f0-9]{64})$/m.exec(result.stdout);
  assert.ok(match);
  return match[1];
}

test("offline swap example creates a fresh private review and isolates the lower minimum", async (t) => {
  const { create, verify, cwd } = await setup(t);
  const name = "swap example";
  const dir = join(cwd, name);
  const example = create(name);
  const pin = fingerprint(example);
  assert.match(example.stdout, /No wallet, keys or funds needed/);
  assert.match(example.stdout, /No transaction was signed or sent/);
  assert.match(example.stdout, /25 USDC/);
  assert.match(example.stdout, /20 USDC/);
  assert.doesNotMatch(example.stdout, /"opening"|privateKey|secretKey|seed/);
  const files = ["changed.bin", "original.bin", "review.json"];
  assert.deepEqual((await readdir(dir)).sort(), files);
  if (process.platform !== "win32") {
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    for (const file of files)
      assert.equal((await stat(join(dir, file))).mode & 0o777, 0o600);
  }
  const review = JSON.parse(await readFile(join(dir, "review.json"), "utf8"));
  assert.equal(review.version, "qavvi-private-solana-review-v1");
  assert.equal(review.policy.kind, "raydium-swap");
  assert.equal(review.policy.minAmountOut, "15000000");
  assert.equal(review.capsule.attestation, undefined);
  assert.equal(review.workerPin, undefined);
  assert.deepEqual(
    Buffer.from(review.message, "base64"),
    await readFile(join(dir, "original.bin")),
  );

  for (const [file, matches] of [
    ["original.bin", true],
    ["changed.bin", false],
  ]) {
    const command =
      "npx --no-install qavvi-verify-capsule 'swap example/review.json' --pin " +
      pin +
      " --message 'swap example/" +
      file +
      "'";
    assert.ok(example.stdout.includes(command));
    const result = verify(name, pin, file);
    assert.equal(result.status, matches ? 0 : 1, result.stderr);
    assert.equal(result.stderr, "");
    const info = JSON.parse(result.stdout);
    assert.equal(info.reviewVerified, true);
    assert.equal(info.signature, "absent");
    assert.equal(info.matches, matches);
    assert.equal(info.authorizesSigning, false);
    assert.deepEqual(
      info.changedFields,
      matches ? [] : ["Minimum output (base units)"],
    );
  }

  const different = fingerprint(create("other"));
  assert.notEqual(different, pin);
  const rejected = verify(name, different, "original.bin");
  assert.equal(rejected.status, 1);
  assert.equal(rejected.stdout, "");
});

test("the walkthrough requires one new directory and never overwrites existing files", async (t) => {
  const { cwd, create } = await setup(t);
  for (const args of [[], ["--other"], ["one", "two"], ["folder\ncommand"]]) {
    const result = create(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.equal(result.stdout, "");
  }
  assert.deepEqual(await readdir(cwd), []);
  fingerprint(create("sample"));
  const saved = join(cwd, "sample", "review.json");
  const bytes = await readFile(saved);
  const duplicate = create("sample");
  assert.equal(duplicate.status, 1);
  assert.equal(duplicate.stdout, "");
  assert.match(duplicate.stderr, /new folder/);
  if (process.platform !== "win32") {
    await symlink("sample", join(cwd, "link"));
    assert.equal(create("link").status, 1);
  }
  assert.deepEqual(await readFile(saved), bytes);
});
