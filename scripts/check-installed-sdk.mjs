// Copy this script into a disposable consumer project. All imports resolve
// there, including the previous release installed under the capsules-baseline alias.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { accessSync, constants, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("./", import.meta.url));
const modules = join(root, "node_modules");
const read = (name) => JSON.parse(readFileSync(join(modules, name, "package.json"), "utf8"));
const baseline = read("capsules-baseline");
const sdk = read("@qavvi/capsules");
assert.equal(sdk.name, "@qavvi/capsules");
assert.equal(baseline.name, sdk.name);
assert.equal(sdk.version, process.argv[2], "Wrong candidate installed");
assert.notEqual(sdk.version, baseline.version);
const entry = (name, path) => name + path.slice(1);

for (const path of Object.keys(baseline.exports)) {
  assert.ok(Object.hasOwn(sdk.exports, path), `Removed SDK entry point ${path}`);
}
for (const bin of Object.keys(baseline.bin)) {
  assert.ok(Object.hasOwn(sdk.bin, bin), `Removed CLI ${bin}`);
}
for (const bin of Object.keys(sdk.bin)) {
  accessSync(join(modules, ".bin", bin), constants.X_OK);
}

const declarations = [];
let retained = 0;
for (const path of Object.keys(sdk.exports)) {
  const name = entry(sdk.name, path);
  const current = await import(name);
  if (Object.hasOwn(baseline.exports, path)) {
    const prior = await import(entry("capsules-baseline", path));
    for (const [key, value] of Object.entries(prior)) {
      assert.ok(Object.hasOwn(current, key), `Removed ${name} export ${key}`);
      assert.equal(typeof current[key], typeof value, `Changed ${name} export ${key}`);
      retained++;
    }
  }
  // A fresh object literal catches missing AND extra value declarations.
  // Type-only exports correctly stay outside keyof typeof import(...).
  const surface = Object.fromEntries(Object.keys(current).map(key => [key, true]));
  declarations.push(
    `const api${declarations.length}: Record<keyof typeof import(${JSON.stringify(name)}), true> = ${JSON.stringify(surface)};`,
  );
}
const dir = mkdtempSync(join(root, "sdk-types-"));
try {
  const file = join(dir, "exports.mts");
  writeFileSync(file, declarations.join("\n"));
  execFileSync(process.execPath, [
    join(modules, "typescript/bin/tsc"), "--noEmit", "--strict", "--module",
    "NodeNext", "--target", "ES2022", file,
  ], { cwd: dir, stdio: "inherit" });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(JSON.stringify({
  baseline: baseline.version, candidate: sdk.version, retained,
  entrypoints: declarations.length, commands: Object.keys(sdk.bin).length,
}));
