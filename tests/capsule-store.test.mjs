import assert from "node:assert/strict";
import { once } from "node:events";
import {
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";

const moduleUrl = new URL("../src/capsules/store.js", import.meta.url);
const supported = isBuiltin("node:sqlite") && Boolean(process.getuid);
const { openCapsuleStore } = supported ? await import(moduleUrl) : {};
const options = {
  skip: !supported && "Requires node:sqlite and POSIX permissions",
};

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-capsules-"));
  const path = join(dir, "verification.sqlite");
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    dir,
    path,
    open(file = path) {
      const store = openCapsuleStore(file);
      stores.push(store);
      return store;
    },
  };
}

test(
  "issued and consumed challenges survive restart, scoped to one store",
  options,
  (t) => {
    const { dir, path, open } = setup(t);
    const { issue, close } = open();
    const first = issue(),
      second = issue();
    assert.ok(/^[0-9a-f]{64}$/.test(first) && first !== second);
    close();
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(readFileSync(path).includes(first), false);
    const deadline = Date.now() + 60_000;
    const other = open(join(dir, "other.sqlite"));
    assert.equal(other.consume(first, deadline), false);
    const reopened = open();
    assert.equal(reopened.consume("0".repeat(64), deadline), false);
    assert.equal(reopened.consume(first, deadline), true);
    reopened.close();
    const { consume } = open();
    assert.equal(consume(first, deadline), false);
    assert.equal(consume(second, deadline), true);
    assert.equal(consume(second, deadline), false);
  },
);

test(
  "rejects malformed inputs and enforces both deadlines at the boundary",
  options,
  (t) => {
    const { issue, consume } = setup(t).open();
    const start = Date.now();
    let now = start;
    t.mock.method(Date, "now", () => now);
    const id = issue(),
      spare = issue();
    const deadline = start + 120_000;
    for (const value of [null, {}, [], 0, id + "0", "G".repeat(64)])
      assert.equal(consume(value, deadline), false);
    for (const value of [
      null,
      [],
      Infinity,
      NaN,
      deadline + 0.5,
      String(deadline),
      start,
      start - 1,
    ])
      assert.equal(consume(id, value), false);
    now = start + 89_999;
    assert.equal(consume(id, deadline), true);
    now++;
    assert.equal(consume(spare, deadline), false);
    const current = issue();
    assert.equal(consume(current, deadline), true);
  },
);

test(
  "a review expiring while the claim commits cannot be used or replayed",
  options,
  (t) => {
    const { issue, consume } = setup(t).open();
    const id = issue();
    const start = Date.now();
    let clockReads = 0;
    t.mock.method(Date, "now", () => start + (clockReads++ < 2 ? 1 : 100));
    assert.equal(consume(id, start + 100), false);
    assert.equal(consume(id, start + 1000), false);
  },
);

test(
  "concurrent verifiers sharing a file get exactly one successful claim",
  options,
  async (t) => {
    const { path, open } = setup(t);
    const store = open();
    const id = store.issue();
    const workerCode = `
    import { parentPort, workerData } from "node:worker_threads";
    import { openCapsuleStore } from "${moduleUrl.href}";
    const store = openCapsuleStore(workerData);
    parentPort.once("message", id => {
      parentPort.postMessage(store.consume(id, Date.now() + 60_000));
      store.close();
    });
    parentPort.postMessage("ready");
  `;
    const workers = [1, 2].map(
      () =>
        new Worker(
          new URL("data:text/javascript," + encodeURIComponent(workerCode)),
          { workerData: path },
        ),
    );
    t.after(() => Promise.all(workers.map((worker) => worker.terminate())));
    await Promise.all(workers.map((worker) => once(worker, "message")));
    const results = await Promise.all(
      workers.map((worker) => {
        const result = once(worker, "message");
        worker.postMessage(id);
        return result;
      }),
    );
    assert.deepEqual(results.flat().sort(), [false, true]);
    assert.equal(store.consume(id, Date.now() + 60_000), false);
  },
);

test("refuses shared directories, insecure files and links", options, (t) => {
  const { dir, path, open } = setup(t);
  assert.throws(() => open(":memory:"), /absolute POSIX/);
  chmodSync(dir, 0o755);
  assert.throws(() => open(), /private/);
  chmodSync(dir, 0o700);
  open().close();
  chmodSync(path, 0o644);
  assert.throws(() => open(), /Unsafe/);
  chmodSync(path, 0o600);
  const link = join(dir, "symlink");
  symlinkSync(path, link);
  assert.throws(() => open(link), /Unsafe/);
  linkSync(path, join(dir, "hardlink"));
  assert.throws(() => open(), /Unsafe/);
});
