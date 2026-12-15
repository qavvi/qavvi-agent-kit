import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appKey, gatewayKey, pairedKey, validKey } from "../src/relay/key.mjs";

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), "qavvi-paired-relay-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const file = join(home, "worker.pair");
  const pin = "a".repeat(64);
  const token = randomBytes(32).toString("hex");
  await writeFile(file, "qavvi-pair-v1:" + pin + ":" + token + ":qwen3-0.6b", {
    mode: 0o600,
  });
  const flags = ["--pair-file", file, "--fingerprint", pin];

  async function run(args) {
    // No CLI validation failure should look up a worker, use a cloud path
    // or open any listening socket.
    const script = `
      import {Server} from "node:net";
      function unexpected(){ process.exit(51); }
      globalThis.fetch=unexpected;
      Server.prototype.listen=unexpected;
      process.argv.splice(1,0,"paired-relay.mjs");
      await import("./cli/paired-relay.mjs");
    `;
    const child = spawn(
      process.execPath,
      ["--input-type=module", "-e", script, "--", ...args],
      {
        cwd: new URL("../", import.meta.url),
        env: { ...process.env, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const [code] = await once(child, "close");
    assert.ok(
      !stdout && stderr && !stderr.includes(token) && !stderr.includes(file),
    );
    return code;
  }
  return { home, file, flags, run, token, pin };
}

test("paired relay requires an explicit absolute pairing file and exactly one trusted lowercase fingerprint", async (t) => {
  const { flags, run, file, pin, token, home } = await fixture(t);
  for (const args of [
    [],
    flags.slice(0, 2),
    flags.slice(2),
    ["--pair-file", "relative.pair", ...flags.slice(2)],
    [...flags.slice(0, 3), pin.toUpperCase()],
    [...flags.slice(0, 3), pin.slice(1)],
    [...flags, "--fingerprint", pin],
    [...flags, "--pair-file", file],
    [...flags, "--key", token],
    [...flags, "--port", "4107"],
  ])
    assert.equal(await run(args), 2);
  await assert.rejects(lstat(join(home, ".qavvi")), { code: "ENOENT" });
});

test("a different fingerprint or insecure pairing file fails before worker discovery or key creation", async (t) => {
  const { home, file, flags, run } = await fixture(t);
  assert.equal(await run([...flags.slice(0, 3), "b".repeat(64)]), 1);
  await chmod(file, 0o644);
  assert.equal(await run(flags), 1);
  await assert.rejects(lstat(join(home, ".qavvi")), { code: "ENOENT" });
});

test(
  "paired relay uses a separate private application credential",
  { skip: !process.getuid },
  async (t) => {
    const { home, token } = await fixture(t);
    const key = await pairedKey(home);
    const file = join(home, ".qavvi", "paired.key");
    assert.ok(validKey(key) && key !== token);
    assert.equal((await lstat(file)).mode & 0o777, 0o600);
    assert.ok((await readFile(file, "utf8")) === key + "\n");
    assert.ok(key === (await pairedKey(home)));
    assert.ok(key !== (await appKey({}, home)));
    assert.ok(key !== (await gatewayKey({}, home)));
    await chmod(file, 0o644);
    await assert.rejects(pairedKey(home));
  },
);
