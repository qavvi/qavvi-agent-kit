import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(
  new URL("../cli/validator-location.mjs", import.meta.url),
);
const frankfurt = { x: 4051542, y: 618526, z: 4870645 };
const hex = "1400000056d23d001e700900f5514a00";

function run(args, input = "", expected = 0) {
  const { status, error, stdout, stderr } = spawnSync(
    process.execPath,
    [cli, ...args],
    {
      input,
      encoding: "utf8",
      timeout: 10000,
    },
  );
  assert.ifError(error);
  assert.equal(status, expected, stderr || stdout);
  if (expected === 2) {
    assert.equal(stdout, "");
    const result = JSON.parse(stderr);
    assert.ok(result.error);
    return result;
  }
  assert.equal(stderr, "");
  return JSON.parse(stdout);
}

test("CLI matches the draft Frankfurt and New York vectors", () => {
  const result = run([
    "--lat-lon",
    "50.110",
    "8.680",
    "--to",
    "--lat-lon",
    "40.710",
    "-74.010",
  ]);
  assert.equal(result.proposal, "SIMD-0674");
  assert.equal(result.status, "draft");
  assert.equal(result.valid, true);
  assert.deepEqual(result.from, {
    point: frankfurt,
    valid: true,
    reason: "ok",
    deviation: 116387798,
    trailingBytes: 0,
    instructionHex: hex,
  });
  assert.deepEqual(result.to.point, { x: 1333729, y: -4654333, z: 4138065 });
  assert.equal(result.distanceSquaredMeters, 35726222993250);
});

test("CLI reports ignored bytes and encodes canonical instruction data", () => {
  const result = run(["--decode", hex.toUpperCase() + "ABCD"]);
  assert.deepEqual(result.from.point, frankfurt);
  assert.equal(result.from.trailingBytes, 2);
  assert.equal(result.from.instructionHex, hex);
  assert.equal("distanceSquaredMeters" in result, false);
});

test("stdin supports either location in any of the three formats", () => {
  const tokyo = { lat: 35.68, lon: 139.69 };
  const result = run(["--stdin"], JSON.stringify({ ...frankfurt, to: tokyo }));
  assert.equal(result.distanceSquaredMeters, 72970699340708);
  const reversed = run(["--stdin"], JSON.stringify({ ...tokyo, to: { hex } }));
  assert.deepEqual(reversed.to, result.from);
  assert.equal(reversed.distanceSquaredMeters, result.distanceSquaredMeters);
});

test("invalid coordinates never produce a distance or an instruction for that point", () => {
  const result = run(
    ["--ecef", "6378139", "0", "0", "--to", "--decode", hex],
    "",
    1,
  );
  assert.equal(result.valid, false);
  assert.equal(result.from.reason, "bounds");
  assert.equal(result.from.deviation, null);
  assert.equal("instructionHex" in result.from, false);
  assert.equal("distanceSquaredMeters" in result, false);
  const origin = run(
    ["--decode", hex, "--to", "--decode", "14" + "00".repeat(15)],
    "",
    1,
  );
  assert.equal(origin.valid, false);
  assert.equal(origin.to.reason, "surface");
  assert.equal("instructionHex" in origin.to, false);
  assert.equal("distanceSquaredMeters" in origin, false);
});

test("CLI rejects malformed and ambiguous arguments", () => {
  for (const args of [
    [],
    ["--lat-lon", "91", "0"],
    ["--lat-lon", "0", "NaN"],
    ["--ecef", "1.5", "0", "0"],
    ["--ecef", "", "0", "0"],
    ["--decode", "00".repeat(16)],
    ["--decode", hex + "0"],
    ["--decode", hex, "--to"],
    ["--stdin", "--decode", hex],
  ])
    run(args, "", 2);
});

test("stdin rejects unknown fields, malformed JSON and oversized input without echoing it", () => {
  for (const input of [
    "private-input",
    '{"lat":"0","lon":0}',
    '{"lat":0,"lon":0,"height":10}',
    '{"lat":0,"lon":0,"to":null}',
    " ".repeat(16385) + '{"lat":0,"lon":0}',
  ]) {
    const result = run(["--stdin"], input, 2);
    assert.doesNotMatch(JSON.stringify(result), /private-input/);
  }
});
