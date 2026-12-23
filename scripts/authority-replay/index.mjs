#!/usr/bin/env node
// Replay raw saved accounts only. No fetch, RPC adapter, wallet or key input.
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  opendirSync,
  readSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { brotliCompressSync, brotliDecompressSync, constants as zlib } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  authorityMainnet,
  authorityDevnet,
  inspectAuthorities,
  maxAuthoritySnapshotBytes,
} from "../../src/capsules/authorities.js";
import {
  checkAuthorityLock,
  maxAuthorityLockBytes,
  parseAuthorityLock,
} from "../../src/capsules/authority-lock.js";

const format = "qavvi.authority-replay.v1";
const limits = { files: 128, bytes: 64 * 1024 * 1024, changesPerSlot: 8 };
const maxPackedBytes = limits.bytes + 1024 * 1024;
const help = `qavvi-replay-authorities LOCK --sha256 HEX (--dir HISTORY [--pack NEW] | --bundle FILE) [--devnet]
  [--history-sha256 HEX] [--from-slot FIRST --through-slot LAST --max-slot-gap SLOTS]
Compare saved public account snapshots against a separately pinned lock.
Bundle replay requires --history-sha256. Packing never overwrites a file.
Optionally require a previously recorded file set and bound sampling gaps.
Exit 0 all matched, 2 invalid inputs, 3 authority or coverage mismatch.
Offline only. This does not verify network consensus.`;

class Failure extends Error {
  constructor(issue, details = {}) {
    super(issue);
    this.details = details;
  }
}
function expect(ok, issue, details) {
  if (!ok) throw new Failure(issue, details);
}
function runStep(issue, fn, details) {
  try {
    return fn();
  } catch (error) {
    if (error instanceof Failure) throw error;
    throw new Failure(issue, details);
  }
}

function options() {
  const { values, positionals, tokens } = parseArgs({
    options: {
      sha256: { type: "string" },
      dir: { type: "string" },
      pack: { type: "string" },
      bundle: { type: "string" },
      "history-sha256": { type: "string" },
      "from-slot": { type: "string" },
      "through-slot": { type: "string" },
      "max-slot-gap": { type: "string" },
      devnet: { type: "boolean" },
    },
    strict: true,
    allowPositionals: true,
    tokens: true,
  });
  expect(
    positionals.length === 1 &&
      positionals[0] &&
      (values.dir === undefined ? values.bundle : values.dir && values.bundle === undefined) &&
      (values.pack === undefined || (values.pack && values.dir)) &&
      (!values.bundle || values["history-sha256"] !== undefined) &&
      /^[0-9a-f]{64}$/.test(values.sha256) &&
      tokens.filter((t) => t.kind === "option").length ===
        Object.keys(values).length,
    "invalid-arguments",
  );
  const historyPin = values["history-sha256"];
  expect(historyPin === undefined || /^[0-9a-f]{64}$/.test(historyPin), "invalid-arguments");
  let window;
  const bounds = [values["from-slot"], values["through-slot"], values["max-slot-gap"]];
  if (bounds.some(value => value !== undefined)) {
    expect(bounds.every(value => /^[1-9][0-9]{0,15}$/.test(value) &&
      Number.isSafeInteger(Number(value))), "invalid-arguments");
    const [fromSlot, throughSlot, maxSlotGap] = bounds.map(Number);
    expect(fromSlot < throughSlot, "invalid-arguments");
    window = { fromSlot, throughSlot, maxSlotGap };
  }
  return {
    historyPin, window,
    path: resolve(positionals[0]),
    dir: values.dir && resolve(values.dir),
    pack: values.pack && resolve(values.pack),
    bundle: values.bundle && resolve(values.bundle),
    pins: {
      sha256: values.sha256,
      genesisHash: values.devnet ? authorityDevnet : authorityMainnet,
    },
  };
}

function stat(path) {
  const info = lstatSync(path, { bigint: true });
  expect(
    !info.isSymbolicLink() && realpathSync.native(path) === path,
    "unsafe-path",
  );
  return info;
}
function unchanged(original, current) {
  expect(
    original.dev === current.dev &&
      original.ino === current.ino &&
      original.size === current.size &&
      original.ctimeNs === current.ctimeNs,
    "input-changed",
  );
}
function read(path, limit, inputs, binary = false) {
  const info = inputs.get(path) ?? stat(path);
  expect(info.isFile() && info.nlink === 1n, "unsafe-path");
  expect(info.size > 0n && info.size <= BigInt(limit), "invalid-size");
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    unchanged(info, fstatSync(fd, { bigint: true }));
    const bytes = Buffer.alloc(Number(info.size));
    for (let pos = 0; pos < bytes.length; ) {
      const n = readSync(fd, bytes, pos, bytes.length - pos, pos);
      expect(n > 0, "input-changed");
      pos += n;
    }
    unchanged(info, fstatSync(fd, { bigint: true }));
    unchanged(info, stat(path));
    inputs.set(path, info);
    if (binary) return bytes;
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } finally {
    closeSync(fd);
  }
}

function list(dir, inputs) {
  const info = stat(dir);
  expect(info.isDirectory(), "invalid-directory");
  inputs.set(dir, info);
  const stream = opendirSync(dir);
  const names = [];
  try {
    for (let entry; (entry = stream.readSync()); ) {
      expect(names.length < limits.files, "too-many-files");
      names.push(entry.name);
    }
  } finally {
    stream.closeSync();
  }
  expect(names.length > 0, "empty-history");
  expect(
    names.every((name) => name.endsWith(".json")) &&
      new Set(names).size === names.length,
    "invalid-directory",
  );
  // Preflight the aggregate budget before decoding even the first batch.
  let total = 0n;
  return names.sort().map((name) => {
    const path = join(dir, name);
    const meta = stat(path);
    total += meta.size;
    expect(total <= BigInt(limits.bytes), "history-too-large");
    inputs.set(path, meta);
    return path;
  });
}

// A recording may be a single raw account or a whole batch. Use the data's
// slot and address, never its filename, as the identity of an observation.
function collect(source, lock, slots, details) {
  const value = JSON.parse(source);
  const records = Array.isArray(value) ? value : [value];
  expect(
    records.length > 0 && records.length <= lock.entries.length,
    "invalid-batch",
    details,
  );
  const inFile = new Set();
  let duplicates = 0;
  for (const record of records) {
    const { address, slot } = record;
    expect(
      slot === records[0].slot && !inFile.has(address),
      "invalid-batch",
      details,
    );
    inFile.add(address);
    expect(
      lock.entries.some((entry) => entry.address === address),
      "unexpected-account",
      details,
    );
    const report = inspectAuthorities(record, {
      address,
      genesisHash: lock.genesisHash,
    });
    expect(slot >= lock.slot, "before-baseline", { ...details, slot });
    if (!slots.has(slot)) slots.set(slot, new Map());
    const group = slots.get(slot);
    if (group.has(address)) {
      // Compare all the raw fields, including supply and unused program bytes.
      expect(
        isDeepStrictEqual(record, group.get(address).record),
        "conflicting-record",
        { ...details, slot },
      );
      duplicates++;
    } else {
      group.set(address, { record, supply: report.supply });
    }
  }
  // SDK snapshots contain no whitespace inside any field value. Round-trip
  // after schema validation so duplicate JSON keys and lossy numbers fail.
  expect(
    source.replace(/[ \r\n\t]/g, "") === JSON.stringify(value),
    "ambiguous-json",
    details,
  );
  return duplicates;
}

function compare(text, lock, slots, pins) {
  const addresses = lock.entries.map((entry) => entry.address);
  const results = [];
  const supplies = addresses.map(() => new Set());
  for (const slot of [...slots.keys()].sort((a, b) => a - b)) {
    const group = slots.get(slot);
    const missing = addresses.filter((address) => !group.has(address));
    expect(!missing.length, "missing-accounts", { slot, missing });
    const snapshots = addresses.map((address, index) => {
      const { record, supply } = group.get(address);
      if (supply !== undefined) supplies[index].add(supply);
      return record;
    });
    const { matched, incomplete, changes } = checkAuthorityLock(
      text,
      snapshots,
      pins,
    );
    results.push({
      slot,
      matched,
      incomplete,
      changedFields: changes.length,
      changes: changes.slice(0, limits.changesPerSlot),
      omittedChanges: Math.max(0, changes.length - limits.changesPerSlot),
    });
  }
  return {
    matched: results.every((row) => row.matched),
    baselineSlot: lock.slot,
    genesisHash: lock.genesisHash,
    lockSha256: pins.sha256,
    accounts: addresses.map((address, index) => ({
      address,
      ...(supplies[index].size > 0 && {
        distinctSupplyValues: supplies[index].size,
      }),
    })),
    firstSlot: results[0].slot,
    lastSlot: results.at(-1).slot,
    slots: results.length,
    matchedSlots: results.filter((row) => row.matched).length,
    changedSlots: results.filter((row) => row.changedFields).length,
    incompleteSlots: results.filter((row) => row.incomplete.length).length,
    results,
  };
}

// Hash the original file bytes in the same pass used for validation. Names and
// enumeration order carry no authority. Repeated files still count separately.
function historyDigest(lockPin, hashes) {
  return createHash("sha256")
    .update(["qavvi.authority-history.v1", lockPin, ...hashes.sort(), ""].join("\n"), "ascii")
    .digest("hex");
}

function coverage(summary, window) {
  const { fromSlot, throughSlot, maxSlotGap } = window;
  const spansWindow = summary.firstSlot <= fromSlot && summary.lastSlot >= throughSlot;
  const gaps = [];
  let largestGap = 0;
  for (let i = 1; i < summary.results.length; i++) {
    const before = summary.results[i - 1].slot;
    const after = summary.results[i].slot;
    // A crossing interval counts in full, even when its endpoints lie
    // outside the requested window. Checking just the overlap hides gaps.
    if (after <= fromSlot || before >= throughSlot) continue;
    const gap = after - before;
    largestGap = Math.max(largestGap, gap);
    if (gap > maxSlotGap) gaps.push({ before, after, gap });
  }
  return { ...window, spansWindow, largestGap, gaps, matched: spansWindow && !gaps.length };
}

// RFC 7464 framing preserves the JSON bytes used for the history digest.
// A valid JSON file never contains an unescaped record separator. Each
// frame has exactly one extra LF, even when the source already ends in LF.
function unpack(file, inputs) {
  const raw = read(file, maxPackedBytes, inputs, true);
  const { buffer, engine } = brotliDecompressSync(raw, {
    info: true,
    maxOutputLength: limits.bytes + 2 * limits.files,
  });
  expect(engine.bytesWritten === raw.length, "invalid-bundle");
  const rows = [];
  let total = 0;
  for (let offset = 0; offset < buffer.length; ) {
    expect(rows.length < limits.files, "too-many-files");
    expect(buffer[offset] === 0x1e, "invalid-bundle");
    const next = buffer.indexOf(0x1e, offset + 1);
    const end = next < 0 ? buffer.length : next;
    expect(buffer[end - 1] === 0x0a, "invalid-bundle");
    const length = end - offset - 2;
    expect(length > 0 && length <= maxAuthoritySnapshotBytes, "invalid-size");
    total += length;
    expect(total <= limits.bytes, "history-too-large");
    rows.push(buffer.subarray(offset + 1, end - 1));
    offset = end;
  }
  expect(rows.length, "empty-history");
  return rows;
}

function publish(path, frames) {
  const parent = dirname(path);
  expect(stat(parent).isDirectory(), "unsafe-path");
  const body = brotliCompressSync(Buffer.concat(frames), {
    params: { [zlib.BROTLI_PARAM_QUALITY]: 4 },
    maxOutputLength: maxPackedBytes,
  });
  // Stage a complete file on the same filesystem. A short write never
  // becomes a bundle, and concurrent writers cannot replace each other.
  const temp = join(parent, ".qavvi-" + randomUUID());
  const fd = openSync(temp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    linkSync(temp, path);
  } finally {
    unlinkSync(temp);
  }
}

function replay() {
  const { path, dir, pins, historyPin, window, pack, bundle } = runStep("invalid-arguments", options);
  const inputs = new Map();
  const text = runStep("invalid-lock", () =>
    read(path, maxAuthorityLockBytes, inputs),
  );
  const lock = runStep("invalid-lock", () => parseAuthorityLock(text, pins));
  expect(!window || window.fromSlot >= lock.slot, "before-baseline");
  const hashes = [];
  if (pack) expect(dirname(pack) !== dir, "invalid-arguments");
  const files = bundle
    ? runStep("invalid-bundle", () => unpack(bundle, inputs))
    : runStep("invalid-directory", () => list(dir, inputs));
  const frames = [];
  const slots = new Map();
  let duplicateRecords = 0;
  for (const [index, file] of files.entries()) {
    const details = { fileIndex: index + 1 };
    runStep(
      "invalid-record",
      () => {
        const source = bundle
          ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(file)
          : read(file, maxAuthoritySnapshotBytes, inputs);
        if (pack) frames.push(Buffer.from("\x1e" + source + "\n"));
        hashes.push(createHash("sha256").update(source, "utf8").digest("hex"));
        duplicateRecords += collect(source, lock, slots, details);
      },
      details,
    );
  }
  const summary = runStep("invalid-record", () =>
    compare(text, lock, slots, pins),
  );
  runStep("input-changed", () => {
    for (const [file, info] of inputs) unchanged(info, stat(file));
  });
  const historySha256 = historyDigest(pins.sha256, hashes);
  expect(!historyPin || historyPin === historySha256, "history-digest-mismatch");
  const check = window ? coverage(summary, window) : null;
  if (pack) runStep("pack-failed", () => publish(pack, frames));
  return {
    files: files.length, duplicateRecords, ...summary,
    historySha256, historyPinned: historyPin !== undefined,
    authoritiesMatched: summary.matched,
    coverage: check,
    matched: summary.matched && (check === null || check.matched),
  };
}

if (process.argv.length === 3 && process.argv[2] === "--help") {
  console.log(help);
} else {
  let result;
  try {
    result = replay();
    if (!result.matched) process.exitCode = 3;
  } catch (error) {
    process.exitCode = 2;
    // Only emit controlled codes and metadata, never arbitrary file contents,
    // filenames or raw parser exceptions.
    const known = error instanceof Failure;
    result = {
      matched: false,
      issue: known ? error.message : "invalid-input",
      ...(known && error.details),
    };
  }
  console.log(
    JSON.stringify({ format, consensusVerified: false, ...result }, null, 2),
  );
}
