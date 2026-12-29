// Runs on public, pinned SolPQ data. No fetching or dependency on unreleased code.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inspectReadiness } from "@qavvi/capsules/readiness";

const revision = "ec23a4369bff09bde0d5c08e694eb86d8dc1ef7f";
const expected = {
  wires: "332bc9d86ecb85739c98d856a79aab8208536d83c753bf2ed61c23489ab58e15",
  sizes: "e356f920d90654435125b2464b21e6e6a14e831f6ae1808e11531d90305161c9",
  invalid: "591126961a98caad54ca75139cdbbf449112622e8de7fc791f22e2dfc4177cfa",
};
const dir = process.argv[2];
assert.ok(dir && process.argv.length === 3, "Pass the path to SolPQ's compat directory.");
const packageVersion = JSON.parse(readFileSync(new URL("./node_modules/@qavvi/capsules/package.json", import.meta.url))).version;
assert.equal(packageVersion, "0.37.0");
function load(name) {
  const bytes = readFileSync(join(dir, name + ".json"));
  assert.equal(createHash("sha256").update(bytes).digest("hex"), expected[name], name + " fixture digest");
  return JSON.parse(bytes);
}
function wire(row) {
  const bytes = Buffer.from(row.wire, "base64");
  assert.equal(bytes.length, row.bytes);
  return bytes;
}
const wires = load("wires").map(row => {
  const r = inspectReadiness(wire(row));
  assert.equal(r.signaturesVerified, true);
  assert.equal(r.format, row.format);
  assert.equal(r.transactionId, row.transaction);
  return { format: r.format, bytes: r.wireBytes, idMatched: true, signaturesVerified: true };
});
const sizes = load("sizes").map(row => {
  const bytes = wire(row);
  if (bytes.length > 8192) {
    assert.throws(() => inspectReadiness(bytes), /Expected signed Solana transaction bytes/);
    return { bytes: row.bytes, signers: row.signers, result: "outside-reader-limit" };
  }
  const r = inspectReadiness(bytes);
  assert.equal(r.version, 2);
  assert.equal(r.signers.length, row.signers);
  assert.equal(r.signaturesVerified, true);
  return { bytes: row.bytes, signers: row.signers, result: "verified" };
});
const controls = { verified: 0, rejected: 0 };
for (const row of load("invalid").vectors.filter(r => r.format === "v2")) {
  const bytes = wire(row);
  if (row.kind === "valid") {
    assert.equal(inspectReadiness(bytes).signaturesVerified, true);
    controls.verified++;
  } else {
    assert.ok(["rules", "bytes"].includes(row.kind));
    assert.throws(() => inspectReadiness(bytes));
    controls.rejected++;
  }
}
assert.deepEqual(controls, { verified: 6, rejected: 18 });
console.log(JSON.stringify({ revision, packageVersion, wires, sizes, v2Controls: controls }, null, 2));
