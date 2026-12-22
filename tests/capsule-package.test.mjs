import assert from "node:assert/strict";
import { readFileSync, statSync } from "node:fs";
import test from "node:test";

const root = new URL("../", import.meta.url);
const json = (path) => JSON.parse(readFileSync(new URL(path, root), "utf8"));
const kit = json("package.json");

test("the React checkout installs this build's exact Capsules archive", () => {
  const { dependencies } = json("examples/react/package.json");
  assert.equal(
    dependencies["@qavvi/capsules"],
    "file:../../qavvi-capsules-" + kit.version + ".tgz",
  );
});

test("the lockfile and public entry points track the source release", () => {
  const lock = json("package-lock.json");
  assert.equal(lock.version, kit.version);
  assert.equal(lock.packages[""].version, kit.version);
  assert.deepEqual(lock.packages[""].bin, kit.bin);
  function target(value) {
    if (typeof value === "string") {
      const path = new URL(value, root);
      assert.ok(path.href.startsWith(root.href));
      assert.ok(statSync(path).isFile(), value);
      return;
    }
    for (const field of Object.values(value)) target(field);
  }
  target(kit.exports);
  target(kit.bin);
});
