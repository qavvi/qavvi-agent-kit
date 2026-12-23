import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("the standalone npm archive includes both TDX releases and usable guides", (t) => {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "qavvi-pack-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { version } = JSON.parse(
    readFileSync(join(root, "package.json"), "utf8"),
  );
  execFileSync(process.execPath, ["scripts/pack-capsules.mjs", dir], {
    cwd: root,
    env: { ...process.env, npm_config_offline: "true" },
    stdio: "pipe",
  });
  execFileSync("tar", ["-xzf", `qavvi-capsules-${version}.tgz`], { cwd: dir });
  const base = join(dir, "package");
  const files = new Set(
    readdirSync(base, { recursive: true }).map((p) => p.replaceAll("\\", "/")),
  );
  const read = (name) => readFileSync(join(base, name), "utf8");
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.name, "@qavvi/capsules");
  assert.equal(manifest.version, version);
  for (const file of Object.values(manifest.bin)) assert.ok(files.has(file), file);
  for (const paths of Object.values(manifest.exports)) {
    for (const file of Object.values(paths)) {
      assert.ok(files.has(posix.normalize(file)), file);
    }
  }

  const guide = read("docs/tdx/README.md");
  const measurements = [...files].filter((p) =>
    /^docs\/tdx\/qavvi-tdx-measurements-[0-9a-f]{64}\.json$/.test(p),
  );
  assert.ok(measurements.length >= 2, "Missing a TDX measurement file");
  for (const file of measurements) {
    const digest = createHash("sha256").update(read(file)).digest("hex");
    assert.ok(guide.includes(posix.basename(file)), file);
    assert.ok(guide.includes(digest), file);
  }
  const policy = "private-review-with-a-wallet-selected-policy";
  assert.ok(read("docs/capsule-swaps.md").includes(`](../README.md#${policy})`));
  for (const file of files) {
    if (!file.endsWith(".md")) continue;
    for (const [, href] of read(file).matchAll(/\]\(([^#)\s]+)/g)) {
      const source = href.match(
        /^https:\/\/github\.com\/qavvi\/qavvi-agent-kit\/(?:blob|tree)\/main\/(.+)$/,
      );
      const message = `${file} links to ${href}`;
      if (source) {
        assert.ok(existsSync(join(root, source[1])), message);
      } else if (!href.includes(":")) {
        assert.ok(files.has(posix.join(posix.dirname(file), href)), message);
      }
    }
  }
});
