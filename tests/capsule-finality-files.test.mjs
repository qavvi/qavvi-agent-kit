import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  truncate,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createFinalityObserver } from "../src/capsules/finality.js";
import {
  loadFinalityCheckpoint as load,
  readEvidenceBytes,
  readFinalityJSON as read,
  saveFinalityCheckpoint as save,
} from "../src/capsules/finality-files.js";

const MAX = 64 * 1024 * 1024;
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-finality-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, "checkpoint.json") };
}

test("the pinned bytes resume a real observer and verify the same target", async (t) => {
  const { dir, file } = await fixture(t);
  const example = (name) =>
    read(
      new URL(
        "../examples/solana/finality-demo/" + name + ".json",
        import.meta.url,
      ),
    );
  const [{ epochs, proofs }, trust, target] = await Promise.all(
    ["bundle", "trust", "target"].map(example),
  );
  const observer = createFinalityObserver(trust, epochs);
  for (const proof of proofs)
    for (const chunk of proof.chunks)
      observer.push(Buffer.from(chunk, "base64"));
  const checkpoint = observer.checkpoint();
  const pin = await save(pathToFileURL(file), checkpoint);
  const bytes = await readFile(file);
  assert.equal(pin, hash(bytes));
  assert.equal(bytes.toString(), JSON.stringify(checkpoint));
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(dir), ["checkpoint.json"]);
  const restored = createFinalityObserver(trust, epochs, await load(file, pin));
  assert.deepEqual(restored.verifyBlock(target), observer.verifyBlock(target));
});

test("a pin covers exact bytes, is mandatory, and is checked before parsing", async (t) => {
  const { file } = await fixture(t);
  const pin = await save(file, { n: 1 });
  assert.deepEqual(await load(pathToFileURL(file), pin), { n: 1 });
  for (const invalid of [
    undefined,
    null,
    1,
    "",
    pin.toUpperCase(),
    pin + " ",
    pin + "\n",
    "z".repeat(64),
  ]) {
    await assert.rejects(load(file, invalid), /lowercase SHA-256/);
  }
  for (const change of ['{"n":1}\n', '{"n":2}', '{"n":', "not-json"]) {
    await writeFile(file, change);
    await assert.rejects(load(file, pin), /digest mismatch/);
  }
});

test("concurrent publication never overwrites and cleans all temporary files", async (t) => {
  const { dir, file } = await fixture(t);
  const results = await Promise.allSettled(
    [1, 2, 3].map((n) => save(file, { n })),
  );
  const winners = results.filter((r) => r.status === "fulfilled");
  assert.equal(winners.length, 1);
  const n = results.indexOf(winners[0]) + 1;
  assert.deepEqual(await load(file, winners[0].value), { n });
  await assert.rejects(save(file, {}), /already exists/);
  assert.deepEqual(await read(file), { n });
  assert.deepEqual(await readdir(dir), ["checkpoint.json"]);
});

test("symlinks, dangling links, parent symlinks and special files fail closed", async (t) => {
  const { dir, file } = await fixture(t);
  const pin = await save(file, { n: 1 });
  const alias = join(dir, "alias");
  const dangling = join(dir, "dangling");
  const parent = join(dir, "parent");
  const fifo = join(dir, "fifo");
  await symlink(file, alias);
  await symlink(join(dir, "nonexistent"), dangling);
  await symlink(dir, parent);
  execFileSync("mkfifo", [fifo]);
  for (const path of [
    alias,
    dangling,
    join(parent, "checkpoint.json"),
    dir,
    fifo,
  ]) {
    await assert.rejects(load(path, pin), /could not read/i);
    await assert.rejects(read(path), /could not read/i);
    await assert.rejects(save(path, {}));
  }
  await assert.rejects(save(join(parent, "new"), {}));
  assert.deepEqual(await load(file, pin), { n: 1 });
  assert.deepEqual((await readdir(dir)).sort(), [
    "alias",
    "checkpoint.json",
    "dangling",
    "fifo",
    "parent",
  ]);
});

test("byte limits include UTF-8 characters and cannot be raised past 64 MiB", async (t) => {
  const { dir, file } = await fixture(t);
  const text = '"é"';
  await writeFile(file, text);
  assert.deepEqual(
    Buffer.from(await readEvidenceBytes(file, 4)),
    Buffer.from(text),
  );
  await assert.rejects(readEvidenceBytes(file), RangeError);
  await assert.rejects(readEvidenceBytes(file, 3), /size limit/);
  assert.equal(await read(file, 4), "é");
  await assert.rejects(read(file, 3), /size limit/);
  for (const limit of [0, -1, 0.5, NaN, "4", MAX + 1])
    await assert.rejects(read(file, limit), RangeError);
  await truncate(file, MAX + 1);
  await assert.rejects(read(file), /size limit/);
  await assert.rejects(load(file, hash(text)), /size limit/);
  await truncate(file, 0);
  await assert.rejects(read(file), /could not read/i);
  await assert.rejects(
    save(join(dir, "large"), "a".repeat(MAX)),
    /exceeds 64 MiB/,
  );
  assert.deepEqual(await readdir(dir), ["checkpoint.json"]);
});

test("strict UTF-8 JSON decoding and serialization failures keep data out of errors", async (t) => {
  const { dir, file } = await fixture(t);
  const invalidUtf8 = Buffer.from([34, 0x80, 34]);
  for (const raw of [
    invalidUtf8,
    "\uFEFF{}",
    '{"private-content"',
    "private-content",
  ]) {
    await writeFile(file, raw);
    await assert.rejects(read(file), {
      message: "Invalid UTF-8 JSON in finality file.",
    });
    await assert.rejects(load(file, hash(raw)), {
      message: "Invalid UTF-8 JSON in finality file.",
    });
  }
  const cycle = {};
  cycle.nested = cycle;
  for (const bad of [
    cycle,
    undefined,
    NaN,
    { n: 1n },
    [undefined],
    {
      get n() {
        throw new Error("private-content");
      },
    },
  ]) {
    await assert.rejects(save(join(dir, "unused"), bad), {
      message: "Finality checkpoint must be JSON serializable.",
    });
  }
  for (const path of [
    null,
    123,
    "",
    "private-content\0",
    new URL("https://example.com/private-content"),
  ]) {
    await assert.rejects(
      read(path),
      (e) => !e.message.includes("private-content"),
    );
    await assert.rejects(
      save(path, {}),
      (e) => !e.message.includes("private-content"),
    );
  }
});

async function filePrototype(dir) {
  const descriptor = await open(dir, "r");
  await descriptor.close();
  return Object.getPrototypeOf(descriptor);
}

test("an interrupted write publishes nothing and cleans up its temporary file", async (t) => {
  const { dir, file } = await fixture(t);
  const prototype = await filePrototype(dir);
  t.mock.method(prototype, "writeFile", async function () {
    await this.write("partial");
    throw new Error("private-content");
  });
  await assert.rejects(save(file, { n: 1 }), {
    message:
      "Could not save finality checkpoint in a physical local directory.",
  });
  assert.deepEqual(await readdir(dir), []);
});

test("a read never follows a changed path or accepts an early EOF", async (t) => {
  const { dir, file } = await fixture(t);
  const text = '{"n":1}';
  const other = join(dir, "replacement");
  const prototype = await filePrototype(dir);
  const readOriginal = prototype.read;
  for (const mutation of ["replace", "shrink", "grow", "earlyEOF"]) {
    await writeFile(file, text);
    await writeFile(other, text);
    const hook = t.mock.method(
      prototype,
      "read",
      async function (...args) {
        if (mutation === "earlyEOF") return { bytesRead: 0 };
        const result = await readOriginal.apply(this, args);
        if (mutation === "replace") await rename(other, file);
        if (mutation === "shrink") await truncate(file, 1);
        if (mutation === "grow") await writeFile(file, text + " ");
        return result;
      },
      { times: 1 },
    );
    await assert.rejects(load(file, hash(text)), /could not read/i);
    hook.mock.restore();
  }
});
