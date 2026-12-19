// Offline boot smoke after a clean locked build. Never contacts Phala,
// a live worker, or production storage. No real credentials or keys.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const dir = fileURLToPath(new URL(".", import.meta.url));
const native = process.argv[2] === "--edgenet-native";
assert.equal(process.argv.length, native ? 3 : 2);
const pins = native ? "edgenet-candidate.json" : "artifact-pins.json";
const release = JSON.parse(await readFile(join(dir, pins), "utf8"));
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const out = await mkdtemp(join(tmpdir(), "qavvi-release-"));
try {
  const build = [join(dir, "build.py"), out];
  if (native) build.push("--edgenet-native");
  execFileSync("python3", build, { stdio: "inherit" });
  const bundle = "qavvi-tdx-worker-" + release.archiveSha256 + ".tgz";
  const bytes = await readFile(join(out, bundle));
  assert.equal(hash(bytes), release.archiveSha256);
  assert.equal(hash(gunzipSync(bytes)), release.tarSha256);
  const compose = await readFile(join(out, "compose.yml"), "utf8");
  assert.equal(hash(compose), release.composeFileSha256);
  assert.ok(compose.includes('const sha = "' + release.archiveSha256 + '";'));
  // Execute the pinned Node entrypoint with local bytes and a temporary
  // filesystem. The actual Dstack socket remains inaccessible to this test.
  const entry = compose.split("\n      - |\n")[1];
  assert.ok(entry?.includes("/run/qavvi"));
  const guest = await mkdtemp(join(out, "guest-"));
  for (const damaged of [true, false]) {
    const script = `
      import { readFileSync } from "node:fs";
      const bytes = readFileSync("${bundle}");
      if (${damaged}) bytes[0] ^= 1;
      globalThis.fetch = async (url, options) => {
        if (url !== "https://qavvi.xyz/sdk/${bundle}" || options.redirect !== "error") {
          throw Error("Boot URL changed.");
        }
        return new Response(bytes);
      };
      ${entry.replaceAll("/run/qavvi", guest)}
    `;
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", script],
      { cwd: out, env: {}, timeout: 15000, encoding: "utf8" },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    if (damaged) {
      assert.match(result.stderr, /Capsule release verification failed/);
      assert.deepEqual(await readdir(guest), []);
    } else {
      assert.match(result.stderr, /Capsule guest refused startup/);
    }
  }
  const factory = native ? "edgenet-native.js" : "solana.js";
  const launcher = await readFile(join(guest, "cli/capsule-dstack.mjs"), "utf8");
  assert.ok(launcher.includes(`createSolanaWorker } from "../src/capsules/${factory}"`));
  console.log(
    "Matched release pins, rejected altered worker and refused unconfigured reviews.",
  );
} finally {
  await rm(out, { recursive: true, force: true });
}
