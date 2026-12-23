import assert from "node:assert/strict";
import test from "node:test";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { authorityDevnet } from "../../src/capsules/authorities.js";
import { createAuthorityLock } from "../../src/capsules/authority-lock.js";

const base = fileURLToPath(new URL(".", import.meta.url));
const script = join(base, "index.mjs");
const load = (name) =>
  JSON.parse(
    readFileSync(
      join(base, "../../tests/fixtures/authorities", name + ".json"),
      "utf8",
    ),
  );
const qavvi = load("qavvi"),
  usdc = load("usdc");
const later = (record, slots) => ({ ...record, slot: record.slot + slots });
function modified(record, edit) {
  const copy = structuredClone(record);
  const bytes = Buffer.from(copy.account.data[0], "base64");
  const result = edit(bytes) ?? bytes;
  copy.account.data[0] = result.toString("base64");
  copy.account.space = result.length;
  return copy;
}

function history(t, rows = [qavvi]) {
  const cwd = mkdtempSync(join(base, ".test-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const path = (name) => join(cwd, name);
  mkdirSync(path("records"));
  const { text, sha256 } = createAuthorityLock(rows, {
    addresses: rows.map((record) => record.address),
    genesisHash: rows[0].genesisHash,
  });
  writeFileSync(path("baseline.json"), text);
  function save(name, record) {
    const file = path("records/" + name);
    writeFileSync(
      file,
      typeof record === "string" || Buffer.isBuffer(record)
        ? record
        : JSON.stringify(record),
    );
    return file;
  }
  function run(
    status = 0,
    { lock = "baseline.json", dir = "records", pin = sha256, extra = [] } = {},
  ) {
    const input = dir === null ? [] : ["--dir", dir];
    const args = [script, lock, "--sha256", pin, ...input, ...extra];
    const result = spawnSync(process.execPath, args, {
      env: {},
      cwd,
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    });
    assert.equal(result.status, status, result.stdout.slice(0, 200));
    assert.equal(result.stderr, "");
    assert.ok(
      !result.stdout.includes(cwd) &&
        !result.stdout.includes("PRIVATE_CONTENT"),
    );
    const output = JSON.parse(result.stdout);
    assert.equal(output.consensusVerified, false);
    assert.equal(output.matched, status === 0);
    return output;
  }
  return { path, save, run, sha256 };
}

test("split records and SDK batches use slot and lock order, with supply changes informational", (t) => {
  const { save, run } = history(t, [qavvi, usdc]);
  const changedSupply = modified(usdc, (bytes) => {
    bytes[36] ^= 1;
  });
  save(
    "00.json",
    JSON.stringify([later(changedSupply, 9), later(qavvi, 9)], null, 2) + "\n",
  );
  save("10.json", usdc);
  save("20.json", qavvi);
  save("30.json", Object.fromEntries(Object.entries(qavvi).reverse()));
  const result = run();
  assert.deepEqual(result, run());
  assert.equal(result.files, 4);
  assert.equal(result.duplicateRecords, 1);
  assert.equal(result.slots, 2);
  assert.equal(result.matchedSlots, 2);
  assert.deepEqual(result.accounts, [
    { address: qavvi.address, distinctSupplyValues: 1 },
    { address: usdc.address, distinctSupplyValues: 2 },
  ]);
  assert.deepEqual(
    result.results.map((r) => r.slot),
    [qavvi.slot, qavvi.slot + 9],
  );
});

test("any drift fails the history even after an authority returns to its original state", (t) => {
  const { save, run } = history(t);
  const minted = modified(qavvi, (bytes) => {
    bytes[0] = 1;
    bytes.fill(9, 4, 36);
  });
  save("one.json", qavvi);
  save("two.json", later(minted, 1));
  save("three.json", later(qavvi, 2));
  const result = run(3);
  assert.equal(result.matchedSlots, 2);
  assert.equal(result.changedSlots, 1);
  assert.deepEqual(
    result.results.map((r) => r.matched),
    [true, false, true],
  );
  const [{ address, field, before, after }] = result.results[1].changes;
  assert.equal(address, qavvi.address);
  assert.equal(field, "Mint");
  assert.equal(before, null);
  assert.equal(typeof after, "string");
});

test("unknown mint extensions fail coverage and cap the list of displayed changes", (t) => {
  const { save, run } = history(t);
  save(
    "one.json",
    modified(qavvi, (bytes) =>
      Buffer.concat([
        bytes,
        ...Array.from({ length: 12 }, (_, i) => Buffer.of(100 + i, 0, 1, 0, i)),
      ]),
    ),
  );
  const result = run(3);
  assert.equal(result.incompleteSlots, 1);
  const [row] = result.results;
  assert.deepEqual(row.incomplete, [qavvi.address]);
  assert.equal(row.changes.length, 8);
  assert.ok(row.omittedChanges > 0);
  assert.equal(row.omittedChanges + row.changes.length, row.changedFields);
});

test("conflicting raw records in one slot fail even when only supply differs", (t) => {
  const { save, run } = history(t);
  save("a.json", qavvi);
  save(
    "b.json",
    modified(qavvi, (bytes) => {
      bytes[36] ^= 1;
    }),
  );
  const result = run(2);
  assert.equal(result.issue, "conflicting-record");
  assert.equal(result.slot, qavvi.slot);
});

test("wrong pins and networks, repeated flags and unexpected CLI modes fail", (t) => {
  const { save, run, sha256 } = history(t);
  save("row.json", qavvi);
  assert.equal(run(2, { pin: "0".repeat(64) }).issue, "invalid-lock");
  assert.equal(run(2, { extra: ["--devnet"] }).issue, "invalid-lock");
  for (const flags of [
    { pin: "" },
    { pin: sha256.toUpperCase() },
    { extra: ["--sha256", sha256] },
    { extra: ["--live"] },
  ])
    assert.equal(run(2, flags).issue, "invalid-arguments");
  const development = { ...qavvi, genesisHash: authorityDevnet };
  const dev = history(t, [development]);
  dev.save("row.json", development);
  assert.equal(
    dev.run(0, { extra: ["--devnet"] }).genesisHash,
    authorityDevnet,
  );
});

test("missing, stale, foreign and mixed-slot batches cannot produce a partial success", (t) => {
  const { save, run } = history(t, [qavvi, usdc]);
  assert.equal(run(2).issue, "empty-history");
  save("row.json", qavvi);
  assert.deepEqual(run(2).missing, [usdc.address]);
  for (const [data, issue] of [
    [[qavvi, later(usdc, 1)], "invalid-batch"],
    [[qavvi, qavvi], "invalid-batch"],
    [later(qavvi, -1), "before-baseline"],
    [{ ...qavvi, genesisHash: authorityDevnet }, "invalid-record"],
    [{ ...qavvi, address: "unknown" }, "unexpected-account"],
  ]) {
    save("row.json", data);
    assert.equal(run(2).issue, issue);
  }
});

test("one malformed file fails the whole run without leaking filenames or contents", (t) => {
  const { save, run } = history(t);
  save("one.json", qavvi);
  for (const value of ["PRIVATE_CONTENT", Buffer.of(255), {}, null, []]) {
    save("two-PRIVATE_CONTENT.json", value);
    assert.equal(run(2).fileIndex, 2);
  }
  save(
    "two-PRIVATE_CONTENT.json",
    JSON.stringify(qavvi).replace('"version":1', '"version":2,"version":1'),
  );
  assert.equal(run(2).issue, "ambiguous-json");
  save("other.txt", "PRIVATE_CONTENT");
  assert.equal(run(2).issue, "invalid-directory");
});

test("reject links in the lock, directory and snapshots", (t) => {
  const { path, save, run } = history(t);
  const record = save("row.json", qavvi);
  symlinkSync("baseline.json", path("link"));
  symlinkSync("records", path("alias"), "dir");
  assert.equal(run(2, { lock: "link" }).issue, "unsafe-path");
  assert.equal(run(2, { dir: "alias" }).issue, "unsafe-path");
  const linked = path("records/linked.json");
  symlinkSync("row.json", linked);
  assert.equal(run(2).issue, "unsafe-path");
  rmSync(linked);
  linkSync(record, linked);
  assert.equal(run(2).issue, "unsafe-path");
});

test("empty, oversized and excessive sets fail before any history is accepted", (t) => {
  const { path, save, run } = history(t);
  const sample = save("empty.json", "");
  assert.equal(run(2).issue, "invalid-size");
  truncateSync(sample, 4 * 1024 * 1024 + 1);
  assert.equal(run(2).issue, "invalid-size");
  // Sparse files exercise the directory budget before data is decoded.
  truncateSync(sample, 1);
  for (let i = 0; i < 16; i++)
    truncateSync(save(i + ".json", ""), 4 * 1024 * 1024);
  assert.equal(run(2).issue, "history-too-large");
  for (let i = 16; i < 128; i++) save(i + ".json", "");
  assert.equal(run(2).issue, "too-many-files");
  truncateSync(path("baseline.json"), 128 * 1024 + 1);
  assert.equal(run(2).issue, "invalid-size");
});

test("pin the complete set of observed bytes independent of names and enumeration order", (t) => {
  const { path, save, run, sha256 } = history(t);
  const first = save("first.json", qavvi);
  const second = save("later.json", later(qavvi, 51));
  const digest = (value) => createHash("sha256").update(value).digest("hex");
  const hashes = [first, second].map(file => digest(readFileSync(file))).sort();
  const pin = digest("qavvi.authority-history.v1\n" + sha256 + "\n" + hashes.join("\n") + "\n");
  const pinned = { extra: ["--history-sha256", pin] };
  assert.equal(run().historySha256, pin);
  assert.equal(run().historyPinned, false);
  renameSync(first, path("records/z.json"));
  assert.equal(run(0, pinned).historyPinned, true);
  const duplicate = save("extra.json", qavvi);
  assert.equal(run(2, pinned).issue, "history-digest-mismatch");
  rmSync(duplicate);
  rmSync(second);
  assert.equal(run().authoritiesMatched, true);
  assert.equal(run(2, pinned).issue, "history-digest-mismatch");
  save("later.json", JSON.stringify(later(qavvi, 51)) + "\n");
  assert.equal(run(2, pinned).issue, "history-digest-mismatch");
});

const limits = (a, b, gap) => [
  "--from-slot", String(qavvi.slot + a), "--through-slot", String(qavvi.slot + b),
  "--max-slot-gap", String(gap),
];

test("separate missing observations from changed authorities and check both ends of the window", (t) => {
  const { save, run } = history(t);
  for (const i of [5, 10, 15, 25, 30]) save(i + ".json", later(qavvi, i));
  const intact = run(0, { extra: limits(5, 15, 5) });
  assert.equal(intact.coverage.matched, true);
  assert.equal(intact.coverage.largestGap, 5);
  const broken = run(3, { extra: [...limits(6, 29, 5), "--history-sha256", intact.historySha256] });
  assert.equal(broken.authoritiesMatched, true);
  assert.equal(broken.matched, false);
  assert.equal(broken.coverage.spansWindow, true);
  assert.deepEqual(broken.coverage.gaps, [
    { before: qavvi.slot + 15, after: qavvi.slot + 25, gap: 10 },
  ]);
  for (const [a, b] of [[0, 15], [25, 31], [40, 45]]) {
    const result = run(3, { extra: limits(a, b, 10) });
    assert.equal(result.coverage.spansWindow, false);
    assert.equal(result.coverage.matched, false);
  }
  assert.equal(run(3, { extra: limits(19, 21, 5) }).coverage.largestGap, 10);
  assert.equal(run(0, { extra: limits(15, 25, 10) }).coverage.matched, true);
});

test("an intact and densely sampled history cannot override a changed account", (t) => {
  const { save, run } = history(t);
  save("one.json", qavvi);
  save("two.json", later(modified(qavvi, bytes => {
    bytes[0] = 1;
    bytes.fill(9, 4, 36);
  }), 1));
  const pin = run(3).historySha256;
  const result = run(3, { extra: ["--history-sha256", pin, ...limits(0, 1, 1)] });
  assert.equal(result.coverage.matched, true);
  assert.equal(result.authoritiesMatched, false);
  assert.equal(result.changedSlots, 1);
});

test("coverage needs an explicit interval and positive decimal safe integers", (t) => {
  const { save, run } = history(t);
  save("one.json", qavvi);
  for (const extra of [
    ["--history-sha256", "a".repeat(63)], ["--from-slot", String(qavvi.slot)],
    ["--max-slot-gap", "50"], limits(1, 1, 1), limits(3, 1, 1), limits(0, 1, 0),
    limits(0, 1, "01"), limits(0, 1, "5e2"), limits(0, 1, 2 ** 53),
    [...limits(0, 2, 1), "--max-slot-gap", "10"],
  ]) assert.equal(run(2, { extra }).issue, "invalid-arguments");
  assert.equal(run(2, { extra: limits(-1, 2, 1) }).issue, "before-baseline");
});

function packed(file, pin, ...extra) {
  return { dir: null, extra: ["--bundle", file, "--history-sha256", pin, ...extra] };
}

test("Brotli JSON sequences replay the exact bytes, including whitespace, without extraction", (t) => {
  const { save, path, run } = history(t);
  const a = JSON.stringify(qavvi, null, 2) + "\n";
  const b = JSON.stringify([later(qavvi, 3)]) + " \t";
  save("a.json", a);
  save("b.json", b);
  const digest = run().historySha256;
  const options = ["--history-sha256", digest];
  const report = run(0, { extra: [...options, "--pack", "batch.br"] });
  const bytes = readFileSync(path("batch.br"));
  assert.equal(brotliDecompressSync(bytes).toString(), "\x1e" + a + "\n\x1e" + b + "\n");
  rmSync(path("records"), { recursive: true });
  assert.deepEqual(run(0, packed("batch.br", digest)), report);
  const check = run(3, packed("batch.br", digest,
    "--from-slot", String(qavvi.slot), "--through-slot", String(qavvi.slot + 3), "--max-slot-gap", "2"));
  assert.equal(check.authoritiesMatched, true);
  assert.equal(check.coverage.gaps.length, 1);
});

test("bundle input needs a separate history digest and cannot combine with a directory or pack", (t) => {
  const { run, save } = history(t);
  save("one.json", qavvi);
  const { historySha256: pin } = run(0, { extra: ["--pack", "x.br"] });
  assert.equal(run(2, { dir: null, extra: ["--bundle", "x.br"] }).issue, "invalid-arguments");
  assert.equal(run(2, packed("x.br", "0".repeat(64))).issue, "history-digest-mismatch");
  for (const flag of ["--dir", "--bundle", "--pack"]) {
    assert.equal(run(2, packed("x.br", pin, flag, "other")).issue, "invalid-arguments");
  }
});

test("pack does not replace files or leave an output for invalid history", (t) => {
  const { path, save, run } = history(t);
  save("one.json", qavvi);
  writeFileSync(path("taken"), "untouched");
  assert.equal(run(2, { extra: ["--pack", "taken"] }).issue, "pack-failed");
  assert.equal(readFileSync(path("taken"), "utf8"), "untouched");
  assert.equal(run(2, { extra: ["--pack", "records/out"] }).issue, "invalid-arguments");
  const extra = ["--pack", "result.br"];
  assert.equal(run(2, { extra: [...extra, "--history-sha256", "0".repeat(64)] }).issue, "history-digest-mismatch");
  save("bad.json", "PRIVATE_CONTENT");
  assert.equal(run(2, { extra }).issue, "invalid-record");
  assert.throws(() => readFileSync(path("result.br")), { code: "ENOENT" });
});

test("malformed, truncated or concatenated Brotli input cannot replay as a valid prefix", (t) => {
  const { path, save, run } = history(t);
  save("mint.json", qavvi);
  const { historySha256: pin } = run(0, { extra: ["--pack", "x.br"] });
  const bytes = readFileSync(path("x.br"));
  const raw = brotliDecompressSync(bytes);
  for (const invalid of [
    bytes.subarray(0, -2), Buffer.concat([bytes, bytes]), Buffer.concat([bytes, Buffer.from([0])]),
    brotliCompressSync(raw.subarray(1)), brotliCompressSync(raw.subarray(0, -1)),
    brotliCompressSync(Buffer.from("\x1e\n")), brotliCompressSync(Buffer.from("\x1ePRIVATE_CONTENT\n")),
    brotliCompressSync(Buffer.from([30, 255, 10])),
  ]) {
    writeFileSync(path("bad.br"), invalid);
    run(2, packed("bad.br", pin));
  }
});

test("bundles keep the raw directory limits and reject links", (t) => {
  const { path, save, run } = history(t);
  save("mint.json", qavvi);
  const { historySha256: pin } = run(0, { extra: ["--pack", "x.br"] });
  symlinkSync("x.br", path("link.br"));
  assert.equal(run(2, packed("link.br", pin)).issue, "unsafe-path");
  writeFileSync(path("too-many.br"), brotliCompressSync("\x1e{}\n".repeat(129)));
  assert.equal(run(2, packed("too-many.br", pin)).issue, "too-many-files");
  writeFileSync(path("too-big.br"), brotliCompressSync("\x1e" + "x".repeat(4194305) + "\n"));
  assert.equal(run(2, packed("too-big.br", pin)).issue, "invalid-size");
});

test("packing preserves evidence and exit 3 when observations leave a gap", (t) => {
  const { save, run } = history(t);
  save("first.json", qavvi);
  save("last.json", later(qavvi, 10));
  const bounds = [
    "--from-slot", String(qavvi.slot),
    "--through-slot", String(qavvi.slot + 10),
    "--max-slot-gap", "9",
  ];
  const pin = run().historySha256;
  const output = run(3, { extra: ["--history-sha256", pin, "--pack", "gap.br", ...bounds] });
  assert.equal(output.coverage.matched, false);
  assert.equal(output.authoritiesMatched, true);
  assert.deepEqual(run(3, packed("gap.br", pin, ...bounds)), output);
});
