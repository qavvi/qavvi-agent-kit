import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createAuthorityLock } from "../src/capsules/authority-lock.js";
import { collect } from "../examples/solana/authority-watch/collect.mjs";
import qavvi from "./fixtures/authorities/qavvi.json" with { type: "json" };

const { text, sha256 } = createAuthorityLock([qavvi], { addresses: [qavvi.address] });
const endpoint = "https://rpc.invalid/secret";
const slot = qavvi.slot + 1;

function setup(t) {
  const parent = mkdtempSync(join(realpathSync.native(tmpdir()), "authority-collector-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const directory = join(parent, "history");
  mkdirSync(directory, { mode: 0o700 });
  const lock = join(parent, "lock.json");
  writeFileSync(lock, text, { mode: 0o600 });
  const replay = (status) => {
    const script = fileURLToPath(new URL("../scripts/authority-replay/index.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script, lock, "--sha256", sha256, "--dir", directory],
      { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, status, result.stderr);
    return JSON.parse(result.stdout);
  };
  return { directory, parent, replay, file: join(directory, slot + ".json") };
}

// Also embedded in an isolated child for interruption tests.
function rpc(account, height, time) {
  return async (_, init) => {
    const { id, method } = JSON.parse(init.body);
    const result = {
      getGenesisHash: account.genesisHash,
      getMultipleAccounts: { context: { slot: height }, value: [account.account, null] },
      getBlockTime: time,
    }[method];
    return Response.json({ id, result, jsonrpc: "2.0" });
  };
}
const now = () => Math.floor(Date.now() / 1000);
async function capture(directory, options = {}) {
  const result = await collect({ directory, text, sha256, endpoint,
    fetcher: rpc(qavvi, slot, now()), ...options });
  assert.equal(result.consensusVerified, false);
  assert.doesNotMatch(JSON.stringify(result), /https:|secret|authority-collector/);
  return result;
}

test("save one complete private batch per increasing slot and replay all losses of coverage", async t => {
  const { directory, file, replay } = setup(t);
  const calls = [];
  const result = await capture(directory, { minContextSlot: slot, fetcher: async (url, init) => {
    assert.equal(url, endpoint);
    calls.push(JSON.parse(init.body));
    return rpc(qavvi, slot, now())(url, init);
  } });
  assert.equal(result.matched, true);
  assert.equal(result.saved, true);
  assert.equal(result.slot, slot);
  assert.deepEqual(calls.map(c => c.method), ["getGenesisHash", "getMultipleAccounts", "getBlockTime"]);
  assert.equal(calls[1].params[1].minContextSlot, slot);
  assert.deepEqual(calls[2].params, [slot]);
  assert.equal(lstatSync(file).mode & 0o777, 0o600);
  assert.equal(lstatSync(file).nlink, 1);
  const original = readFileSync(file, "utf8");
  assert.deepEqual(JSON.parse(original), [{ ...qavvi, slot }]);
  assert.equal(replay(0).matched, true);

  for (const [height, offset, mask, reason] of [
    [slot + 1, 0, 1, "drift"], [slot + 2, 166, 64, "incomplete"],
  ]) {
    const changed = structuredClone(qavvi);
    const bytes = Buffer.from(changed.account.data[0], "base64");
    bytes[offset] ^= mask;
    changed.account.data[0] = bytes.toString("base64");
    const result = await capture(directory, { fetcher: rpc(changed, height, now()) });
    assert.equal(result.reason, reason);
    assert.equal(result.saved, true);
    assert.equal(result.matched, false);
    assert.equal((await capture(directory, { fetcher: rpc(qavvi, height, now()) })).reason,
      "non-increasing-slot");
  }
  assert.equal((await capture(directory)).reason, "non-increasing-slot");
  assert.equal(readFileSync(file, "utf8"), original);
  const history = replay(3);
  assert.equal(history.slots, 3);
  assert.equal(history.incompleteSlots, 1);
  assert.equal(history.matchedSlots, 1);
});

test("invalid pins, malformed evidence and untrusted times create no records", async t => {
  const { directory, parent } = setup(t);
  const bad = structuredClone(qavvi);
  bad.account.data[0] = "---";
  for (const options of [
    { minContextSlot: slot + 1 }, { minContextSlot: 0 }, { sha256: "0".repeat(64) },
    { endpoint: "http://bad.invalid/secret" }, { fetcher: undefined },
    { fetcher: rpc(bad, slot, now()) }, { fetcher: async () => { throw Error(endpoint); } },
    ...[null, now() - 121, now() + 60].map(time => ({ fetcher: rpc(qavvi, slot, time) })),
  ]) {
    const result = await capture(directory, options);
    assert.equal(result.saved, false);
    assert.equal(result.matched, false);
  }
  assert.deepEqual(readdirSync(directory), []);
  assert.deepEqual(readdirSync(parent).sort(), ["history", "lock.json"]);
});

test("refuse relative paths, symlinks, loose permissions and aliased history before contacting RPC", async t => {
  const { directory, parent, file } = setup(t);
  let calls = 0;
  async function invalid(dir) {
    const result = await capture(dir, { fetcher: () => { calls++; } });
    assert.equal(result.reason, "invalid-history");
  }
  const alias = join(parent, "alias");
  symlinkSync(directory, alias);
  await invalid(alias);
  await invalid("./history");
  await invalid(directory + "/../history");
  for (const dir of [parent, directory]) {
    chmodSync(dir, 0o755);
    await invalid(directory);
    chmodSync(dir, 0o700);
  }
  symlinkSync(join(parent, "lock.json"), file);
  await invalid(directory);
  unlinkSync(file);
  linkSync(join(parent, "lock.json"), file);
  await invalid(directory);
  assert.equal(calls, 0);
});

test("refuse a replacement directory or a concurrent slot publication", async t => {
  for (const swap of [true, false]) {
    const { directory, file } = setup(t);
    const result = await capture(directory, { fetcher: async (url, init) => {
      if (JSON.parse(init.body).method === "getBlockTime") {
        if (swap) {
          renameSync(directory, directory + "-old");
          mkdirSync(directory, { mode: 0o700 });
        } else writeFileSync(file, "existing", { mode: 0o600 });
      }
      return rpc(qavvi, slot, now())(url, init);
    } });
    assert.equal(result.saved, false);
    assert.equal(result.matched, false);
    if (swap) assert.deepEqual(readdirSync(directory), []);
    else assert.equal(readFileSync(file, "utf8"), "existing");
  }
});

test("interrupt before or just after publication, recover the sibling and resume", async t => {
  const module = new URL("../examples/solana/authority-watch/collect.mjs", import.meta.url);
  for (const linked of [false, true]) {
    const { directory, file, parent, replay } = setup(t);
    // process.exit deliberately skips finally blocks, as a terminated writer would.
    const script = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { linkSync, writeFileSync } = fs;
      if (${linked}) fs.linkSync = (...args) => { linkSync(...args); process.exit(73); };
      else fs.writeFileSync = (fd, bytes) => { writeFileSync(fd, bytes.subarray(0, 16)); process.exit(73); };
      syncBuiltinESMExports();
      const { collect } = await import(${JSON.stringify(module.href)});
      ${rpc.toString()}
      await collect({ ...${JSON.stringify({ directory, text, sha256, endpoint })},
        fetcher: rpc(${JSON.stringify(qavvi)}, ${slot}, Math.floor(Date.now() / 1000)) });
    `;
    const interrupted = spawnSync(process.execPath, ["--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 5000 });
    assert.equal(interrupted.status, 73, interrupted.stderr);
    const stages = readdirSync(parent).filter(name => name.endsWith(".part"));
    assert.equal(stages.length, 1);
    const stage = join(parent, stages[0]);
    if (linked) {
      assert.deepEqual(JSON.parse(readFileSync(file)), [{ ...qavvi, slot }]);
      assert.equal(lstatSync(stage).ino, lstatSync(file).ino);
      assert.equal(lstatSync(file).nlink, 2);
      assert.equal(replay(2).matched, false);
      assert.equal((await capture(directory)).reason, "invalid-history");
    } else {
      assert.deepEqual(readdirSync(directory), []);
      assert.equal(lstatSync(stage).size, 16);
    }
    unlinkSync(stage);
    const resumed = await capture(directory, { fetcher: rpc(qavvi, linked ? slot + 1 : slot, now()) });
    assert.equal(resumed.saved, true);
    assert.equal(replay(0).slots, linked ? 2 : 1);
  }
});
