import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  authorityDevnet,
  authorityMainnet,
} from "../src/capsules/authorities.js";
import {
  parseAuthorityLock,
  checkAuthorityLock,
  createAuthorityLock,
  readAuthorityLock,
  maxAuthorityLockBytes,
} from "../src/capsules/authority-lock.js";

const fixture = fileURLToPath(
  new URL("./fixtures/authorities/", import.meta.url),
);
const cli = fileURLToPath(new URL("../cli/authorities.mjs", import.meta.url));
const snapshot = (name) =>
  JSON.parse(readFileSync(join(fixture, name + ".json"), "utf8"));
const qavvi = snapshot("qavvi"),
  usdc = snapshot("usdc");
const rows = [qavvi, usdc],
  addresses = rows.map((row) => row.address);
const { text, lock, sha256 } = createAuthorityLock(rows, { addresses });
const digest = (source) => createHash("sha256").update(source).digest("hex");
function change(row, offset, n = 1) {
  const copy = structuredClone(row);
  const bytes = Buffer.from(row.account.data[0], "base64");
  bytes[offset] ^= n;
  copy.account.data[0] = bytes.toString("base64");
  return copy;
}
function cliResult(args, code = 0, env = {}) {
  try {
    const res = execFileSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      stdio: "pipe",
      env: { ...process.env, ...env },
      timeout: 10000,
    });
    assert.equal(code, 0);
    return JSON.parse(res);
  } catch (e) {
    assert.equal(e.status, code, e.stderr);
    return code === 3 ? JSON.parse(e.stdout) : e.stderr;
  }
}
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "authority-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name) => join(dir, name);
}
test("a deterministic human review file pins the complete set of authority fields", () => {
  assert.equal(text, JSON.stringify(lock, null, 2) + "\n");
  assert.equal(sha256, digest(text));
  assert.deepEqual(parseAuthorityLock(text, { sha256 }), lock);
  assert.deepEqual(
    lock.entries.map((e) => e.address),
    addresses,
  );
  assert.equal(lock.entries[0].fields["Update metadata"], null);
  assert.equal(lock.entries[0].fields.Freeze, null);
  assert.equal(
    lock.entries[1].fields.Mint,
    "BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG",
  );
  assert.equal(lock.entries[1].fields.supply, undefined);
  const result = checkAuthorityLock(text, rows, { sha256 });
  assert.equal(result.matched, true);
  assert.equal(result.consensusVerified, false);
  assert.equal(result.slot, 484765545);
});
test("a mutable supply is not authority drift, enabling minting and changing a key both are", () => {
  const after = [change(qavvi, 36), change(usdc, 39)].map((r) => ({
    ...r,
    slot: r.slot + 1,
  }));
  assert.equal(checkAuthorityLock(text, after, { sha256 }).matched, true);
  const changed = [change(change(qavvi, 0), 4), change(usdc, 50)];
  const d = checkAuthorityLock(text, changed, { sha256 });
  assert.equal(d.matched, false);
  assert.deepEqual(
    d.changes.map((c) => [c.field, c.address]),
    [
      ["Mint", addresses[0]],
      ["Freeze", addresses[1]],
    ],
  );
  assert.equal(d.changes[0].before, null);
  assert.equal(d.changes[1].before, lock.entries[1].fields.Freeze);
  assert.notEqual(d.changes[0].after, null);
  assert.equal(
    checkAuthorityLock(text, [qavvi, change(usdc, 44)], { sha256 }).matched,
    false,
  );
});
test("reject reordered, stale, duplicated, unknown or mixed-slot inputs", () => {
  for (const candidate of [
    [usdc, qavvi],
    [usdc],
    [qavvi, qavvi],
    [],
    [qavvi, { ...usdc, slot: usdc.slot + 1 }],
    rows.map((r) => ({ ...r, slot: r.slot - 1 })),
  ])
    assert.throws(() => checkAuthorityLock(text, candidate, { sha256 }));
  assert.throws(() =>
    createAuthorityLock(rows, { addresses: [addresses[0], addresses[0]] }),
  );
  assert.throws(() => createAuthorityLock([], { addresses: [] }));
  assert.throws(() =>
    createAuthorityLock(rows, { addresses, genesisHash: authorityDevnet }),
  );
  assert.throws(() =>
    checkAuthorityLock(text, rows, { sha256, minContextSlot: usdc.slot + 1 }),
  );
  const unknown = change(qavvi, 166, 64);
  assert.throws(() =>
    createAuthorityLock([unknown], { addresses: [qavvi.address] }),
  );
  const result = checkAuthorityLock(text, [unknown, usdc], { sha256 });
  assert.equal(result.matched, false);
  assert.deepEqual(result.incomplete, [qavvi.address]);
});
test("validate independent hash and expected genesis before any network use", async () => {
  let count = 0;
  const rpc = async () => {
    count++;
    throw Error("unexpected request");
  };
  for (const params of [
    { sha256: sha256.toUpperCase() },
    { sha256: "0".repeat(64) },
    { sha256: undefined },
    { sha256, genesisHash: authorityDevnet },
  ])
    await assert.rejects(() => readAuthorityLock(text, { ...params, rpc }));
  assert.equal(count, 0);
  assert.throws(() =>
    parseAuthorityLock(text.replace("Freeze", "Freezes"), { sha256 }),
  );
  for (const bad of [
    text.trim(),
    text.replace("{", '{ "format": "other", '),
    text.replace("Freeze", "<script>"),
    text.replace("Update metadata", "__proto__"),
    text.replace(usdc.address, qavvi.address),
    text.replace("484765545", "1.5"),
    "a".repeat(maxAuthorityLockBytes + 1),
  ]) {
    assert.throws(() => parseAuthorityLock(bad, { sha256: digest(bad) }));
  }
});
test("one batch pins the genesis, account order, minimum slot and commitment", async () => {
  const calls = [];
  const minContextSlot = lock.slot + 125;
  const rpc = async (method, params) => {
    calls.push(method);
    if (method === "getGenesisHash") return authorityMainnet;
    const [keys, config] = params;
    assert.deepEqual(keys.slice(0, 2), addresses);
    assert.deepEqual(config, {
      commitment: "finalized",
      encoding: "base64",
      minContextSlot,
    });
    return {
      context: { slot: minContextSlot },
      value: keys.map(
        (k) => rows.find((r) => r.address === k)?.account ?? null,
      ),
    };
  };
  const { check, reads } = await readAuthorityLock(text, {
    sha256,
    rpc,
    minContextSlot,
  });
  assert.equal(check.matched, true);
  assert.equal(check.slot, minContextSlot);
  assert.deepEqual(
    reads.map((r) => r.snapshot.address),
    addresses,
  );
  assert.deepEqual(calls, ["getGenesisHash", "getMultipleAccounts"]);
});
test("CLI can create and check locks offline, never replaces existing output", (t) => {
  const file = sandbox(t),
    record = file("both.json"),
    target = file("output.json");
  writeFileSync(record, JSON.stringify(rows));
  const offline = { QAVVI_AUTHORITY_RPC_URL: "not-a-url" };
  const args = ["lock", ...addresses, "--record", record, "--out", target];
  assert.equal(cliResult(args, 0, offline).sha256, sha256);
  assert.equal(readFileSync(target, "utf8"), text);
  assert.match(cliResult(args, 2), /new file/);
  const check = ["check", target, "--sha256", sha256, "--record", record];
  assert.equal(cliResult(check, 0, offline).matched, true);
  writeFileSync(record, JSON.stringify([qavvi, change(usdc, 50)]));
  assert.equal(cliResult(check, 3).changes[0].field, "Freeze");
  assert.equal(
    cliResult(["inspect", ...addresses, "--record", record]).reports.length,
    2,
  );
  assert.equal(readFileSync(target, "utf8"), text);
});
test("CLI keeps secrets out of diagnostics and rejects conflicting modes, irregular files and malformed input", (t) => {
  const file = sandbox(t);
  const pub = join(fixture, "qavvi.json");
  symlinkSync(pub, file("symlink"));
  writeFileSync(file("bad"), "{PRIVATE-VALUE");
  const inspect = ["inspect", qavvi.address, "--record", pub];
  for (const args of [
    [...inspect, "--live"],
    [...inspect, "--save", file("save")],
    [...inspect, "--record", pub],
    [...inspect, "--min-slot", "1e3"],
    ["scan", qavvi.address, "--record", pub],
    ["inspect", qavvi.address, "--record", file("symlink")],
    ["inspect", qavvi.address, "--record", file("bad")],
    ["check", pub, "--record", pub],
    ["lock", qavvi.address, "--out", file("lock")],
    ["scan", qavvi.address, "--rpc-url", "PRIVATE-VALUE"],
    ["scan", qavvi.address],
  ]) {
    const err = cliResult(args, 2, {
      QAVVI_AUTHORITY_RPC_URL: "http://PRIVATE-VALUE",
    });
    assert.doesNotMatch(err, /PRIVATE-VALUE/);
  }
});
