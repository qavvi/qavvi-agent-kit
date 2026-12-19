import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  copyFileSync,
  linkSync,
  lstatSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openFinalityJournal } from "../src/capsules/finality-journal.js";

const header = JSON.stringify({
  network: "synthetic",
  pins: ["first", "second"],
});
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "finality-journal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "observer.sqlite");
  function open(anchor, overrides = {}) {
    const handle = openFinalityJournal({ path, header, anchor, ...overrides });
    t.after(() => handle.close());
    return handle;
  }
  return { dir, path, open };
}
function mutate(path, sql) {
  const db = new DatabaseSync(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

test("the journal pins its header and exact UTF-8 vote bytes, with 1-based sequence numbers", (t) => {
  const { open, path } = fixture(t);
  const journal = open();
  const root = journal.head();
  assert.equal(root.count, 0);
  assert.equal(
    root.digest,
    createHash("sha256")
      .update("qavvi.finality.journal.root.v1\0")
      .update(header)
      .digest("hex"),
  );
  assert.ok(Object.isFrozen(root));
  assert.equal(lstatSync(path).mode & 0o777, 0o600);
  const text = '{"block":"α"}';
  const first = journal.append(text);
  const previous = Buffer.from(root.digest, "hex");
  const sequence = Buffer.alloc(8);
  sequence.writeBigUInt64LE(1n);
  const expected = createHash("sha256")
    .update("qavvi.finality.journal.vote.v1\0")
    .update(previous)
    .update(sequence)
    .update(text)
    .digest("hex");
  assert.deepEqual(first, { count: 1, digest: expected });
  assert.equal(journal.read(1), text);
  const second = journal.append(text);
  assert.notEqual(second.digest, first.digest);
  assert.deepEqual(journal.head(), second);
  for (const i of [0, -1, 3, 1.2, "1", 1n, null, NaN])
    assert.throws(() => journal.read(i));
  assert.equal(journal.read(2), text);
  journal.close();
  assert.throws(() => journal.head());
  assert.throws(() => journal.append(text));
  journal.close();
});

test("a pinned prefix recovers committed suffix votes before another append", (t) => {
  const { open } = fixture(t);
  const initial = open();
  const root = initial.head();
  const prefix = initial.append("first");
  const tail = initial.append("second");
  initial.close();
  const restored = open(prefix.digest);
  assert.deepEqual(restored.head(), tail);
  assert.throws(() => restored.read(1), /Replay/);
  assert.throws(() => restored.append("bad"), /Replay/);
  const rows = [];
  restored.replay((text, seq) => rows.push([text, seq]));
  assert.deepEqual(rows, [
    ["first", 1],
    ["second", 2],
  ]);
  assert.equal(restored.read(2), "second");
  const next = restored.append("third");
  restored.close();
  const fromRoot = open(root.digest);
  const replay = [];
  fromRoot.replay((text) => replay.push(text));
  assert.deepEqual(replay, ["first", "second", "third"]);
  assert.deepEqual(fromRoot.head(), next);
});

test("recovery authenticates every stored vote before callbacks run", (t) => {
  const { open, path } = fixture(t);
  const journal = open();
  const root = journal.head();
  const first = journal.append("first");
  const last = journal.append("last");
  journal.close();
  for (const anchor of [
    undefined,
    null,
    "",
    "A".repeat(64),
    "0".repeat(64),
    "a".repeat(65),
  ])
    assert.throws(() => open(anchor));
  assert.throws(() => open(last.digest, { header: header + " " }));
  assert.deepEqual(open(last.digest).head(), last);
  mutate(path, "UPDATE journal_votes SET payload=x'616263' WHERE seq=2");
  for (const anchor of [root, first, last])
    assert.throws(() => open(anchor.digest));
});

test("rollback, holes, truncation and schema changes stop replay", (t) => {
  const { dir, open, path } = fixture(t);
  const journal = open();
  const root = journal.head();
  journal.append("first");
  const before = join(dir, "before");
  copyFileSync(path, before);
  journal.append("second");
  const latest = journal.append("third");
  journal.close();
  assert.throws(() => open(latest.digest, { path: before }));
  for (const [i, sql] of [
    "DELETE FROM journal_votes WHERE seq=2",
    "DELETE FROM journal_votes WHERE seq=3",
    "UPDATE journal_head SET count=2",
    "DELETE FROM journal_head",
    "CREATE TRIGGER altered AFTER INSERT ON journal_votes BEGIN DELETE FROM journal_votes; END",
  ].entries()) {
    const changed = join(dir, "copy" + i);
    copyFileSync(path, changed);
    mutate(changed, sql);
    assert.throws(() => open(root.digest, { path: changed }));
  }
  truncateSync(path, 50);
  assert.throws(() => open(latest.digest));
});

test("a concurrent commit invalidates every older handle, including readers and writers", (t) => {
  const { open } = fixture(t);
  const writer = open();
  const anchor = writer.append("one").digest;
  const actions = [
    (j) => j.head(),
    (j) => j.read(1),
    (j) => j.append("stale"),
    (j) => j.replay(() => assert.fail("stale callback")),
  ];
  const contenders = actions.map(() => {
    const j = open(anchor);
    j.replay(() => {});
    return j;
  });
  const head = writer.append("two");
  actions.forEach((fn, i) => {
    assert.throws(() => fn(contenders[i]), /changed/);
    assert.throws(() => contenders[i].head(), /unavailable/);
  });
  assert.deepEqual(writer.head(), head);
  assert.equal(writer.append("three").count, 3);
  const rows = [];
  open(head.digest).replay((text) => rows.push(text));
  assert.deepEqual(rows, ["one", "two", "three"]);
});

test("failed replay propagates the original conflict and permanently disables that handle", (t) => {
  const { open } = fixture(t);
  const j = open();
  const first = j.append("one");
  const anchor = j.append("two");
  j.close();
  const restore = open(first.digest);
  const conflict = Object.assign(Error("conflict"), {
    code: "QAVVI_FINALITY_CONFLICT",
  });
  assert.throws(
    () =>
      restore.replay((_, seq) => {
        if (seq === 2) throw conflict;
      }),
    (err) => err === conflict,
  );
  for (const fn of [
    () => restore.head(),
    () => restore.read(1),
    () => restore.append("no"),
    () => restore.replay(() => {}),
  ])
    assert.throws(fn);
  const rejected = open(anchor.digest);
  assert.throws(() => rejected.replay(async () => true), /synchronous/);
  assert.throws(() => rejected.head());
  assert.deepEqual(open(anchor.digest).head(), anchor);
});

test("a journal accepts only bounded strings and never exposes storage paths or payloads through its diagnostics", (t) => {
  const { dir, open } = fixture(t);
  const j = open();
  const ascii = "a".repeat(8192);
  const multi = "é".repeat(4096);
  j.append(ascii);
  const head = j.append(multi);
  for (const bad of [
    multi + "é",
    ascii + "x",
    "",
    null,
    123,
    Buffer.from("abc"),
    "\ud800",
  ])
    assert.throws(() => j.append(bad));
  assert.deepEqual(j.head(), head);
  assert.equal(j.read(1), ascii);
  assert.equal(j.read(2), multi);
  j.close();
  const sentinel = "sensitive-sentinel";
  const path = join(dir, sentinel);
  writeFileSync(path, sentinel, { mode: 0o600 });
  assert.throws(
    () => open(head.digest, { path }),
    (err) => !err.message.includes(sentinel) && !err.message.includes(dir),
  );
});

test("a journal cannot be overwritten, substituted through links or created by a missing-file resume", (t) => {
  const { dir, open, path } = fixture(t);
  const absent = join(dir, "not-found.sqlite");
  assert.throws(() => open("a".repeat(64), { path: absent }));
  assert.throws(() => lstatSync(absent), { code: "ENOENT" });
  const j = open();
  const anchor = j.append("private contents").digest;
  const before = readFileSync(path);
  assert.throws(() => open(), /already exists/);
  assert.deepEqual(readFileSync(path), before);
  const symlink = join(dir, "alias");
  symlinkSync(path, symlink);
  assert.throws(() => open(anchor, { path: symlink }));
  assert.throws(() => open(undefined, { path: symlink }));
  const parent = join(dir, "parent");
  symlinkSync(dir, parent);
  assert.throws(() => open(anchor, { path: join(parent, "observer.sqlite") }));
  const link = join(dir, "hard");
  linkSync(path, link);
  assert.throws(() => open(anchor, { path: link }));
  rmSync(link);
  renameSync(path, join(dir, "old"));
  writeFileSync(path, before, { mode: 0o600 });
  assert.throws(() => j.head());
  assert.throws(() => j.append("changed"));
});

test("an out-of-band file change stops a running reader before serving cached state", (t) => {
  const { path, open } = fixture(t);
  const j = open();
  j.append("journal-row-bound-to-trusted-head");
  const bytes = readFileSync(path);
  const offset = bytes.indexOf("journal-row-bound-to-trusted-head");
  assert.ok(offset !== -1);
  bytes[offset] ^= 1;
  writeFileSync(path, bytes);
  assert.throws(() => j.head(), /changed/);
  assert.throws(() => j.read(1), /unavailable/);
});
