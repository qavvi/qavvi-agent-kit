import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  maxHistoryBytes,
  maxCheckpointBytes,
  parseProjectJson,
} from "../cli/project-json.mjs";

const read = (text) => parseProjectJson(Buffer.from(text));

test("project JSON preserves canonical keys, escaped text and whitespace inside strings", () => {
  const unsigned = {
    nullValue: null,
    data: [[], {}, true, false, 0, 0.1, 1e-8, 1e21],
    'a" b\t': "  [ \n { , : } ]  ",
    escaped: '\\"\\\\ " } 😀\tCafé\u0000 \\ \r',
    ["__proto__"]: { constructor: "toJSON" },
  };
  const fixture = JSON.parse(
    readFileSync("tests/fixtures/project-history.json", "utf8"),
  );
  const value = { ...fixture, snapshot: unsigned };
  for (const space of [0, 2, "\t"]) {
    const json = JSON.stringify(value, null, space).replaceAll("\n", "\r\n");
    assert.deepEqual(read(" \r\n" + json + "\t "), value);
  }
});

test("project JSON rejects ambiguous encodings even in nested unsigned data", () => {
  for (const item of [
    '{"n":1,"n":1}',
    '{"x":{"n":0,"n":3}}',
    '{"n":1,"\\u006e":1}',
    '{"\\u006e":1}',
    '{"x":"\\u0061"}',
    '{"x":"a\\/b"}',
    '{"2":2,"1":1}',
    '{"x":1.0}',
    '{"x":1e0}',
    '{"x":-0}',
    '{"x":9007199254740993}',
    '{"x":1e999}',
  ]) {
    const text = '{"a":[true,null,' + item + "]}";
    assert.doesNotThrow(() => JSON.parse(text));
    assert.throws(() => read(text));
  }
  for (const value of ["{}", '{"a":[]}', '{"x":" \\\\ "}']) {
    assert.throws(() => read("\ufeff" + value));
    assert.throws(() => read(value + "{}"));
  }
  for (const text of ["[]", "null", "false", "1", '""', '{"x":\v1}'])
    assert.throws(() => read(text));
  assert.throws(() =>
    parseProjectJson(Buffer.from([123, 34, 0xff, 34, 58, 49, 125])),
  );
});

test("project file limits apply before parsing or expanding the object graph", () => {
  const bytes = Buffer.from('{"text":"🟢"}');
  assert.deepEqual(parseProjectJson(bytes, bytes.length), { text: "🟢" });
  for (const limit of [bytes.length - 1, NaN, Infinity, maxHistoryBytes + 1])
    assert.throws(() => parseProjectJson(bytes, limit));
  assert.throws(() =>
    parseProjectJson(Buffer.alloc(maxCheckpointBytes + 1), maxCheckpointBytes),
  );
  const nested = (depth) =>
    '{"x":' + "[".repeat(depth) + "0" + "]".repeat(depth) + "}";
  assert.doesNotThrow(() => read(nested(31)));
  assert.throws(() => read(nested(32)));
  assert.throws(() => read('{"x":[' + "0,".repeat(1_000_000) + "0]}"));
});

function bench(...args) {
  const child = spawnSync(
    process.execPath,
    ["scripts/benchmark-project-history.mjs", ...args],
    { encoding: "utf8", timeout: 30000 },
  );
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stderr, "");
  const stats = JSON.parse(child.stdout);
  assert.ok(stats.peakRssKiB > 0 && stats.parseMs >= 0);
  return stats;
}

test("history measurements distinguish signed batches, a single export and parser stress", () => {
  const batch = bench("--batch", "6");
  assert.equal(batch.workload, "independent-fixture-replays");
  assert.equal(batch.verifiedRows, 6);
  assert.equal(batch.histories, 2);
  assert.equal(batch.longestHistory, 5);
  const single = bench(
    "tests/fixtures/project-qavvi.json",
    "--mint",
    "F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump",
  );
  assert.equal(single.workload, "single-export");
  assert.equal(single.longestHistory, 1);
  assert.equal(single.verifiedRows, 1);
  const boundary = bench("--boundary");
  assert.equal(boundary.workload, "broken-link-rejection");
  assert.equal(boundary.bytes, 32 * 1024 * 1024);
  assert.equal(boundary.rowsParsed, 4096);
  assert.equal(boundary.verifiedPrefixRows, 5);
  assert.equal(boundary.firstBrokenSequence, 5);
  assert.equal(boundary.verifiedRows, undefined);
  const comparison = bench("--compare-boundary");
  assert.equal(comparison.workload, "two-export-comparison");
  assert.equal(comparison.bytesPerExport, maxHistoryBytes);
  assert.equal(comparison.histories, 2);
  assert.equal(comparison.verifiedRows, 10);
  assert.equal(comparison.longestHistory, 5);
  assert.ok(comparison.verifyMs >= 0);
});

test("a failed history benchmark does not publish timings, user input or paths", () => {
  for (const args of [
    ["--batch", "0"],
    ["--batch", "4097"],
    ["--compare-boundary", "private.json"],
    ["tests/fixtures/project-qavvi.json", "--mint", "wrong-mint"],
    ["private.json", "--mint", "::error::"],
  ]) {
    const child = spawnSync(
      process.execPath,
      ["scripts/benchmark-project-history.mjs", ...args],
      { encoding: "utf8", timeout: 15000 },
    );
    assert.ifError(child.error);
    assert.equal(child.status, 1);
    assert.equal(child.stdout, "");
    assert.match(child.stderr, /^History benchmark failed\./);
    assert.doesNotMatch(child.stderr, /\.json|::|wrong-mint|\/|peakRss/);
  }
});
