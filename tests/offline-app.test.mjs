import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const command = new URL("../cli/verify-offline.mjs", import.meta.url);
const pin = (bytes) => ({
  bytes: bytes.length,
  sha256: createHash("sha256").update(bytes).digest("hex"),
});

// Install a copy of the real command with synthetic release pins. The CLI
// itself deliberately offers no way to override the trusted digests.
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-offline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const sub of ["cli", "src", "downloads"]) await mkdir(join(dir, sub));
  const cli = join(dir, "cli", "verify-offline.mjs");
  await copyFile(command, cli);
  const downloads = join(dir, "downloads");
  const app = Buffer.from("<!doctype html><script>throw Error()</script>\r\n");
  const general = Buffer.alloc(2 * 256 * 1024 + 71, 0x9a);
  const coder = Buffer.alloc(general.length, 0x24);
  const extra = Buffer.alloc(general.length, 0x76);
  const pins = {
    app: pin(app),
    general: pin(general),
    coder: pin(coder),
    small135: pin(extra),
  };
  await writeFile(join(dir, "src", "offline-pins.json"), JSON.stringify(pins));
  await writeFile(join(downloads, "app.html"), app);
  await writeFile(join(downloads, "general.gguf"), general);
  await writeFile(join(downloads, "coder.gguf"), coder);
  await writeFile(join(downloads, "renamed.gguf"), extra);
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      cwd: downloads,
      encoding: "utf8",
      timeout: 5000,
    });
  return { app, general, pins, downloads, run };
}

test("The kit ships explicit app and model pins, without requiring package installation", async () => {
  const pins = JSON.parse(
    await readFile(
      new URL("../src/offline-pins.json", import.meta.url),
      "utf8",
    ),
  );
  for (const required of ["app", "coder", "general"])
    assert.ok(Object.hasOwn(pins, required));
  for (const id of Object.keys(pins))
    assert.match(id, /^[a-z][a-z0-9-]{0,63}$/);
  for (const { bytes, sha256 } of Object.values(pins)) {
    assert.ok(Number.isSafeInteger(bytes) && bytes > 0);
    assert.match(sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(
    new Set(Object.values(pins).map((p) => p.sha256)).size,
    Object.keys(pins).length,
  );
});

test("Every pinned GGUF matches the published offline model registry", async () => {
  const { localModels } = await import(
    "../review/src/assistant/local-models.js"
  );
  const { app, ...pins } = JSON.parse(
    await readFile(
      new URL("../src/offline-pins.json", import.meta.url),
      "utf8",
    ),
  );
  assert.ok(app);
  const expected = Object.fromEntries(
    Object.entries(localModels).map(([id, { bytes, digest }]) => [
      id,
      { bytes, sha256: digest },
    ]),
  );
  assert.deepEqual(pins, expected);
});

test("Select a pinned model by ID without trusting a filename or adjacent manifest", async (t) => {
  const { run, pins, downloads } = await setup(t);
  for (const args of [
    ["--model", "small135", "renamed.gguf", "app.html"],
    ["app.html", "--model", "small135", "renamed.gguf"],
  ]) {
    const checked = run(...args);
    assert.equal(checked.status, 0);
    assert.ok(
      checked.stdout.includes("small135 SHA-256 " + pins.small135.sha256),
    );
    assert.ok(checked.stdout.includes(pins.app.sha256));
    assert.equal(checked.stderr, "");
  }
  assert.equal(run("--model", "general", "general.gguf", "app.html").status, 0);
  await writeFile(
    join(downloads, "offline-pins.json"),
    JSON.stringify({ small135: pins.general, unknown: pins.general }),
  );
  const swapped = run("--model", "small135", "general.gguf", "app.html");
  assert.equal(swapped.status, 1);
  assert.equal(swapped.stdout, "");
  for (const id of [
    "app",
    "unknown",
    "__proto__",
    "constructor",
    "toString",
    "../general",
  ]) {
    const invalid = run("--model", id, "app.html", "app.html");
    assert.equal(invalid.status, 2);
    assert.equal(invalid.stdout, "");
  }
  if (process.platform !== "win32") {
    await symlink("renamed.gguf", join(downloads, "alias.gguf"));
    assert.equal(
      run("--model", "small135", "alias.gguf", "app.html").status,
      1,
    );
  }
});

test("A renamed exact app and each selected binary pass, without interpreting the files", async (t) => {
  const { run, pins } = await setup(t);
  const html = run("app.html");
  assert.equal(html.status, 0);
  assert.match(html.stdout, /Model file was not checked/);
  for (const name of ["general", "coder"]) {
    const ok = run("--" + name, name + ".gguf", "app.html");
    assert.equal(ok.status, 0);
    assert.ok(ok.stdout.includes(pins.app.sha256));
    assert.ok(ok.stdout.includes(pins[name].sha256));
    assert.equal(ok.stderr, "");
  }
});

test("Changed app bytes fail even if adjacent checksums and manifests agree", async (t) => {
  const { app, run, downloads } = await setup(t);
  const altered = Buffer.from(app);
  altered[1] ^= 1;
  for (const bad of [altered, app.subarray(1), Buffer.concat([app, app])]) {
    await writeFile(join(downloads, "app.html"), bad);
    await writeFile(join(downloads, "offline.sha256"), pin(bad).sha256);
    await writeFile(
      join(downloads, "offline-pins.json"),
      JSON.stringify({ app: pin(bad) }),
    );
    const failed = run("app.html");
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");
    assert.doesNotMatch(failed.stderr, /<script>/);
  }
});

test("Model swaps and changes near the end of a streamed model reject the entire check", async (t) => {
  const { run, general, downloads } = await setup(t);
  assert.equal(run("app.html", "--coder", "general.gguf").status, 1);
  general[general.length - 1] ^= 1;
  await writeFile(join(downloads, "general.gguf"), general);
  const failed = run("app.html", "--general", "general.gguf");
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
});

test("Invalid options, duplicate inputs, missing files, directories and links cannot select a different release", async (t) => {
  const { run, downloads } = await setup(t);
  for (const args of [
    [],
    ["app.html", "second.html"],
    ["app.html", "--sha256", "00".repeat(32)],
    ["app.html", "--general", "general.gguf", "--general", "general.gguf"],
    ["app.html", "--coder", "coder.gguf", "--general", "general.gguf"],
    ["app.html", "--model", "small135"],
    ["app.html", "renamed.gguf", "--model", "small135"],
    [
      "app.html",
      "--model",
      "small135",
      "renamed.gguf",
      "--coder",
      "coder.gguf",
    ],
    ["app.html", "--model", "small135", "renamed.gguf", "--model", "general"],
  ])
    assert.equal(run(...args).status, 2);
  const missing = run("private-filename.html");
  assert.equal(missing.status, 1);
  assert.doesNotMatch(missing.stderr + missing.stdout, /private-filename/);
  assert.equal(run(".").status, 1);
  if (process.platform !== "win32") {
    await symlink("app.html", join(downloads, "alias.html"));
    assert.equal(run("alias.html").status, 1);
  }
});
