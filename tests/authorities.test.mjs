import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import bs58 from "bs58";
import qavvi from "./fixtures/authorities/qavvi.json" with { type: "json" };
import usdc from "./fixtures/authorities/usdc.json" with { type: "json" };
import qday from "./fixtures/authorities/qday.json" with { type: "json" };
import {
  authorityDevnet,
  authorityInventory,
  authorityMainnet,
  authorityRpc,
  diffAuthorities,
  inspectAuthorities,
  maxAuthoritySnapshotBytes,
  readAuthorities,
  readAuthorityBatch,
} from "../src/capsules/authorities.js";

const q = { address: "F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump" };
const u = { address: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" };
const v = {
  address: "4BXR6Y9BbvzQ6eKwBvsdMpKfCrL1JHntmkJGbg7eQVfi",
  genesisHash: authorityDevnet,
};
const dataAddress = "9BCbY8QU55ZTwvXfPR2k9bhHDbAGtdLu7QvfuGkchZCA";
const devAuthority = "EXbee4D59MLbAHMX5PDdJ34AhNESujqir4ufMjrEZtG2";
const first = Buffer.from(bs58.decode(u.address));
const second = Buffer.from(bs58.decode(q.address));
const rpcAccount = ({ owner, executable, space, data }) => ({
  owner,
  executable,
  data,
  space: Number(space),
});
const vault = {
  version: 1,
  address: qday.addresses[0],
  genesisHash: qday.genesis,
  slot: Number(qday.slot),
  account: rpcAccount(qday.value[0]),
  programData: rpcAccount(qday.value[1]),
};

function raw(account) {
  return Buffer.from(account.data[0], "base64");
}
function encode(account, bytes) {
  return {
    ...account,
    space: bytes.length,
    data: [bytes.toString("base64"), "base64"],
  };
}
function change(snapshot, what, update) {
  const bytes = raw(snapshot[what]);
  update(bytes);
  return { ...snapshot, [what]: encode(snapshot[what], bytes) };
}

test("mainnet Qavvi and USDC observations distinguish unset from active authorities", () => {
  const result = inspectAuthorities(qavvi, q);
  assert.equal(result.address, q.address);
  assert.equal(result.genesisHash, authorityMainnet);
  assert.equal(result.slot, 484765545);
  assert.equal(result.kind, "mint");
  assert.equal(result.supply, "974098360224333");
  assert.equal(result.decimals, 6);
  assert.equal(result.complete, true);
  assert.equal(result.consensusVerified, false);
  assert.deepEqual(result.extensions, ["MetadataPointer", "TokenMetadata"]);
  assert.deepEqual(
    result.authorities,
    ["Mint", "Freeze", "Metadata pointer", "Update metadata"].map((role) => ({
      role,
      address: null,
    })),
  );
  assert.deepEqual(result.references, [
    { role: "Metadata address", address: q.address },
  ]);
  assert.equal(authorityInventory(result).get("Metadata address"), q.address);
  assert.deepEqual(inspectAuthorities(usdc, u).authorities, [
    { role: "Mint", address: "BJE5MMbqXjVwjAF7oxwPYXnTXDyspzZyt4vwenNw5ruG" },
    { role: "Freeze", address: "7dGbd2QZcCKcTndnHcTL8q7SMVXAkp688NTQYwrRCrar" },
  ]);
});

test("deployed program and mint retain the same authority in Qavvi's Q-Day Audit record", () => {
  const p = inspectAuthorities(vault, v);
  assert.equal(p.kind, "program");
  assert.deepEqual(p.authorities, [{ role: "Upgrade", address: devAuthority }]);
  assert.equal(p.codeBytes, 10976);
  assert.equal(
    p.codeSha256,
    "14e631050a7d20fee482ddac89ca8d7f10ef2b171b2c831ff3e138a82bd35f55",
  );
  assert.equal(p.programData, dataAddress);
  assert.equal(p.deployedSlot, 535991182);
  assert.equal(p.slot, 535992255);
  assert.equal(p.consensusVerified, false);
  const mint = inspectAuthorities(
    {
      ...vault,
      address: qday.addresses[2],
      account: rpcAccount(qday.value[2]),
      programData: null,
    },
    {
      address: "1V7iu58VGE5umh3dRE5RyccQLsVjhx8XUQxYYjbbJyS",
      genesisHash: authorityDevnet,
    },
  );
  assert.equal(mint.authorities[0].address, devAuthority);
  assert.equal(mint.supply, "1");
});

test("program decoding checks owner, pointer PDA, loader state, slot and ELF marker", () => {
  for (const edited of [
    { ...vault, programData: null },
    { ...vault, programData: { ...vault.programData, executable: true } },
    {
      ...vault,
      programData: { ...vault.programData, owner: qavvi.account.owner },
    },
    { ...vault, account: { ...vault.account, executable: false } },
    { ...vault, account: { ...vault.account, owner: qavvi.account.owner } },
    {
      ...vault,
      account: encode(vault.account, raw(vault.account).subarray(0, 35)),
    },
    {
      ...vault,
      programData: encode(
        vault.programData,
        raw(vault.programData).subarray(0, 45),
      ),
    },
    change(vault, "account", (b) => (b[0] = 3)),
    change(vault, "account", (b) => (b[5] ^= 1)),
    change(vault, "programData", (b) => (b[0] = 2)),
    change(vault, "programData", (b) =>
      b.writeBigUInt64LE(BigInt(vault.slot + 1), 4),
    ),
    change(vault, "programData", (b) => (b[12] = 2)),
    change(vault, "programData", (b) => (b[45] = 0)),
  ])
    assert.throws(() => inspectAuthorities(edited, v));
  assert.throws(
    () =>
      inspectAuthorities(
        { ...vault, address: q.address },
        { address: q.address, genesisHash: authorityDevnet },
      ),
    /program data address/,
  );
  const newer = change(vault, "programData", (b) =>
    b.writeBigUInt64LE(BigInt(vault.slot), 4),
  );
  assert.match(inspectAuthorities(newer, v).warnings[0], /later slot/);
});

test("diff separates authority revocation, deployment changes and code region including padding", () => {
  const removed = change(vault, "programData", (b) => (b[12] = 0));
  assert.deepEqual(diffAuthorities(vault, removed, v).changes, [
    {
      field: "Upgrade",
      before: devAuthority,
      after: null,
      beforePresent: true,
      afterPresent: true,
    },
  ]);
  const edited = change(vault, "programData", (b) => {
    b[b.length - 1] ^= 1;
  });
  assert.deepEqual(
    diffAuthorities(vault, edited, v).changes.map((c) => c.field),
    ["codeSha256"],
  );
  const padded = {
    ...vault,
    programData: encode(
      vault.programData,
      Buffer.concat([raw(vault.programData), Buffer.alloc(128)]),
    ),
  };
  assert.deepEqual(
    diffAuthorities(vault, padded, v).changes.map((c) => c.field),
    ["codeBytes", "codeSha256"],
  );
  const redeployed = change(vault, "programData", (b) =>
    b.writeBigUInt64LE(535991185n, 4),
  );
  assert.deepEqual(
    diffAuthorities(vault, redeployed, v).changes.map((c) => c.field),
    ["deployedSlot"],
  );
  assert.equal(diffAuthorities(vault, vault, v).changed, false);
});

test("mint account options distinguish stale bodies, explicit zero key and u64 supply", () => {
  const canceled = change(usdc, "account", (b) => (b[0] = 0));
  const zero = change(usdc, "account", (b) => b.fill(0, 4, 36));
  assert.equal(inspectAuthorities(canceled, u).authorities[0].address, null);
  assert.equal(
    inspectAuthorities(zero, u).authorities[0].address,
    "11111111111111111111111111111111",
  );
  const max = change(usdc, "account", (b) =>
    b.writeBigUInt64LE(2n ** 64n - 1n, 36),
  );
  assert.equal(inspectAuthorities(max, u).supply, "18446744073709551615");
  const supply = diffAuthorities(usdc, max, u);
  assert.equal(supply.changed, false);
  assert.equal(supply.supplyChanged, true);
  assert.deepEqual(supply.changes, []);
  const owner = {
    ...usdc,
    account: { ...usdc.account, owner: qavvi.account.owner },
  };
  assert.deepEqual(
    diffAuthorities(usdc, owner, u).changes.map((c) => c.field),
    ["owner"],
  );
  const decimals = change(usdc, "account", (b) => (b[44] = 3));
  assert.deepEqual(
    diffAuthorities(usdc, decimals, u).changes.map((c) => c.field),
    ["decimals"],
  );
  assert.deepEqual(
    diffAuthorities(usdc, canceled, u).changes.map((c) => c.field),
    ["Mint"],
  );
});

function ext(type, data) {
  const header = Buffer.alloc(4);
  header.writeUInt16LE(type);
  header.writeUInt16LE(data.length, 2);
  return Buffer.concat([header, data]);
}
function mint(...tlv) {
  const header = Buffer.alloc(166);
  header[45] = 1;
  header[165] = 1;
  return {
    ...qavvi,
    account: encode(qavvi.account, Buffer.concat([header, ...tlv])),
  };
}

test("extension authority controls and references are separately addressable", () => {
  const records = [
    [1, 108, "Transfer fee"],
    [3, 32, "Close mint"],
    [4, 65, "Confidential transfer"],
    [10, 52, "Interest rate"],
    [12, 32, "Permanent delegate"],
    [14, 64, "Transfer hook", "Transfer hook program"],
    [16, 129, "Confidential fee"],
    [18, 64, "Metadata pointer", "Metadata address"],
    [19, 80, "Update metadata"],
    [20, 64, "Group pointer", "Group address"],
    [21, 80, "Update group"],
    [22, 64, "Group member pointer", "Group member address"],
    [25, 56, "UI multiplier"],
    [26, 33, "Pause"],
    [28, 32, "Approve burns"],
  ];
  for (const [type, size, role, reference] of records) {
    const data = Buffer.alloc(size);
    first.copy(data);
    if (reference || [1, 19, 21].includes(type)) second.copy(data, 32);
    const report = inspectAuthorities(mint(ext(type, data)), q);
    const inventory = authorityInventory(report);
    assert.equal(report.complete, true);
    assert.equal(report.authorities[2].role, role);
    assert.equal(inventory.get(role), u.address);
    assert.equal(inventory.size, 7 + (reference || type === 1 ? 1 : 0));
    if (reference)
      assert.deepEqual(report.references, [
        { role: reference, address: q.address },
      ]);
    if (type === 1)
      assert.equal(inventory.get("Withdraw withheld fees"), q.address);
    const edited = mint(ext(type, Buffer.from(data).fill(0, 0, 32)));
    const diff = diffAuthorities(mint(ext(type, data)), edited, q);
    assert.deepEqual(
      diff.changes.map((c) => c.field),
      [role],
    );
    assert.equal(diff.changes[0].after, null);
  }
  const other = mint(
    ext(6, Buffer.of(2)),
    ext(9, Buffer.alloc(0)),
    ext(23, Buffer.concat([second, first, Buffer.alloc(8)])),
    ext(24, Buffer.alloc(196)),
    Buffer.alloc(2),
  );
  const report = inspectAuthorities(other, q);
  assert.deepEqual(report.references, [
    { role: "Parent group", address: u.address },
  ]);
  assert.deepEqual(report.extensions, [
    "DefaultAccountState",
    "NonTransferable",
    "TokenGroupMember",
    "ConfidentialMintBurn",
  ]);
  assert.equal(report.complete, true);
});

test("unknown mint extensions preserve opaque hash and fail completeness even without a change", () => {
  const a = mint(ext(64, first));
  const b = mint(ext(64, second));
  const result = inspectAuthorities(a, q);
  assert.equal(result.complete, false);
  assert.match(result.warnings[0], /unknown authority/);
  assert.deepEqual(result.opaqueExtensions, [
    { type: 64, sha256: createHash("sha256").update(first).digest("hex") },
  ]);
  assert.equal(diffAuthorities(a, a, q).changed, false);
  assert.equal(diffAuthorities(a, a, q).complete, false);
  const diff = diffAuthorities(a, b, q);
  assert.equal(diff.changed, true);
  assert.equal(diff.complete, false);
  assert.match(diff.changes[0].field, /Unknown extension 64/);
  const nullable = diffAuthorities(mint(), mint(ext(12, Buffer.alloc(32))), q);
  assert.deepEqual(
    nullable.changes.find((c) => c.field === "Permanent delegate"),
    {
      field: "Permanent delegate",
      before: null,
      after: null,
      beforePresent: false,
      afterPresent: true,
    },
  );
});

test("reject malformed token records, disallowed TLV layouts and mismatched embedded mints", () => {
  const metadata = Buffer.concat([first, second, Buffer.alloc(16)]);
  const bogusString = Buffer.from(metadata);
  bogusString.writeUInt32LE(0xffff_ffff, 64);
  const bogusCount = Buffer.from(metadata);
  bogusCount.writeUInt32LE(0xffff_ffff, 76);
  const invalidUtf8 = Buffer.concat([
    first,
    second,
    Buffer.from([1, 0, 0, 0, 0xff]),
    Buffer.alloc(12),
  ]);
  for (const snapshot of [
    change(usdc, "account", (b) => (b[1] = 1)),
    change(usdc, "account", (b) => (b[46] = 2)),
    change(usdc, "account", (b) => (b[45] = 0)),
    { ...usdc, account: encode(usdc.account, Buffer.alloc(165)) },
    { ...usdc, account: encode(usdc.account, raw(qavvi.account)) },
    { ...qavvi, programData: vault.programData },
    change(qavvi, "account", (b) => (b[165] = 2)),
    change(qavvi, "account", (b) => (b[85] = 1)),
    mint(ext(1, Buffer.alloc(107))),
    mint(ext(12, first), ext(12, first)),
    mint(ext(15, Buffer.alloc(1))),
    mint(ext(6, Buffer.of(3))),
    mint(Buffer.of(0, 0, 0, 1)),
    mint(Buffer.of(1, 0)),
    mint(Buffer.of(0, 1, 100, 0, 1)),
    mint(ext(19, Buffer.alloc(79))),
    mint(ext(19, bogusString)),
    mint(ext(19, bogusCount)),
    mint(ext(19, invalidUtf8)),
    mint(ext(19, Buffer.concat([metadata, Buffer.alloc(1)]))),
    mint(ext(19, Buffer.alloc(80))),
    mint(ext(21, Buffer.alloc(80))),
    mint(ext(23, Buffer.alloc(72))),
    mint(
      ...Array.from({ length: 65 }, (_, i) => ext(100 + i, Buffer.alloc(0))),
    ),
  ])
    assert.throws(() =>
      inspectAuthorities(snapshot, { address: snapshot.address }),
    );
});

test("SPL multisig surfaces signer positions, threshold and repeated keys", () => {
  const data = Buffer.alloc(355);
  data.set([2, 2, 1]);
  data.set(first, 3);
  data.set(second, 35);
  for (const owner of [qavvi.account.owner, usdc.account.owner]) {
    const ms = { ...qavvi, account: encode({ ...qavvi.account, owner }, data) };
    const result = inspectAuthorities(ms, q);
    assert.equal(result.kind, "multisig");
    assert.equal(result.threshold, 2);
    assert.deepEqual(result.members, [u.address, q.address]);
    const repeat = change(ms, "account", (b) => b.set(first, 35));
    assert.match(inspectAuthorities(repeat, q).warnings[0], /more than once/);
    assert.deepEqual(
      diffAuthorities(ms, repeat, q).changes.map((c) => c.field),
      ["Signer 2"],
    );
    const high = change(ms, "account", (b) => (b[0] = 3));
    assert.match(inspectAuthorities(high, q).warnings[0], /exceeds/);
    assert.equal(diffAuthorities(ms, high, q).changes[0].field, "threshold");
    for (const [i, value] of [
      [0, 0],
      [0, 12],
      [1, 0],
      [1, 12],
      [2, 0],
      [2, 2],
    ])
      assert.throws(() =>
        inspectAuthorities(
          change(ms, "account", (b) => (b[i] = value)),
          q,
        ),
      );
  }
});

test("strict pins, canonical base64 and slot floors apply offline", () => {
  assert.throws(
    () => inspectAuthorities(vault, { address: v.address }),
    /genesis/,
  );
  assert.throws(
    () => inspectAuthorities(vault, { ...v, address: q.address }),
    /address/,
  );
  assert.throws(
    () => inspectAuthorities(qavvi, { ...q, minContextSlot: qavvi.slot + 1 }),
    /stale/,
  );
  const newer = { ...qavvi, slot: qavvi.slot + 1 };
  assert.equal(
    diffAuthorities(qavvi, newer, { ...q, minContextSlot: newer.slot }).changed,
    false,
  );
  assert.throws(() => diffAuthorities(newer, qavvi, q), /older/);
  assert.throws(() => inspectAuthorities(qavvi, { ...q, anything: true }));
  for (const field of [0, NaN, Number.MAX_SAFE_INTEGER + 1, "1", null, -1]) {
    assert.throws(() =>
      inspectAuthorities(qavvi, { ...q, minContextSlot: field }),
    );
    assert.throws(() => inspectAuthorities({ ...qavvi, slot: field }, q));
  }
  for (const bad of [
    { version: 2 },
    { slot: 0 },
    { extra: "authority" },
    { programData: undefined },
  ])
    assert.throws(() => inspectAuthorities({ ...qavvi, ...bad }, q));
  const base = usdc.account.data[0];
  assert.ok(base.endsWith("w=="));
  for (const account of [
    { data: [base, "jsonParsed"] },
    { data: [base, "base64", 0] },
    { data: [base.replace(/w==$/, "x=="), "base64"] },
    { data: [base.slice(0, -1), "base64"] },
    { data: [base.slice(0, -2) + "!!", "base64"] },
    { space: 81 },
    { space: 131073 },
    { space: "82" },
    { executable: 1 },
    { owner: u.address },
    { extra: "metadata" },
  ])
    assert.throws(() =>
      inspectAuthorities(
        { ...usdc, account: { ...usdc.account, ...account } },
        u,
      ),
    );
  let invoked = false;
  const getter = Object.defineProperty({ ...usdc }, "address", {
    get() {
      invoked = true;
      return u.address;
    },
  });
  assert.throws(() => inspectAuthorities(getter, u));
  assert.equal(invoked, false);
});

function observed(value, slot = usdc.slot) {
  return { context: { slot, apiVersion: "test" }, value };
}

test("batch compares genesis first and reads one bank with deduplicated keys and no writes", async () => {
  const previous = structuredClone(qavvi);
  const usd = structuredClone(usdc);
  const rows = [{ ...usd.account, lamports: 42 }, previous.account, null, null];
  const calls = [];
  const addresses = [u.address, q.address, u.address];
  const result = readAuthorityBatch({
    addresses,
    minContextSlot: usdc.slot - 1,
    async rpc(method, params) {
      calls.push([method, params]);
      return method === "getGenesisHash" ? authorityMainnet : observed(rows);
    },
  });
  addresses[0] = v.address;
  const reads = await result;
  assert.deepEqual(
    calls.map(([m]) => m),
    ["getGenesisHash", "getMultipleAccounts"],
  );
  assert.deepEqual(calls[0][1], []);
  const [keys, config] = calls[1][1];
  assert.deepEqual(keys.slice(0, 2), [u.address, q.address]);
  assert.equal(new Set(keys).size, 4);
  assert.deepEqual(config, {
    commitment: "finalized",
    encoding: "base64",
    minContextSlot: usdc.slot - 1,
  });
  rows[0].data[0] = "replaced";
  assert.deepEqual(
    reads.map((r) => r.snapshot),
    [usdc, qavvi],
  );
  for (const { report, snapshot } of reads)
    assert.deepEqual(
      report,
      inspectAuthorities(JSON.parse(JSON.stringify(snapshot)), {
        address: snapshot.address,
      }),
    );
});

test("single program lookup requests the derived ProgramData PDA in the same batch", async () => {
  const result = await readAuthorities({
    ...v,
    async rpc(method, params) {
      if (method === "getGenesisHash") return authorityDevnet;
      assert.equal(method, "getMultipleAccounts");
      assert.deepEqual(params, [
        [v.address, dataAddress],
        { commitment: "finalized", encoding: "base64" },
      ]);
      return observed([vault.account, vault.programData], vault.slot);
    },
  });
  assert.deepEqual(result.snapshot, vault);
  assert.deepEqual(result.report, inspectAuthorities(vault, v));
});

test("invalid addresses, slot floors and batch sizes fail before sending an RPC request", async () => {
  let count = 0;
  const rpc = async () => {
    count++;
  };
  for (const addresses of [
    [],
    Array(11).fill(q.address),
    [q.address, "bad"],
    "bad",
    new Array(1),
    null,
  ])
    await assert.rejects(readAuthorityBatch({ addresses, rpc }));
  for (const args of [
    { address: "bad" },
    { ...q, minContextSlot: 0 },
    { ...q, genesisHash: "bad" },
    { ...q, commitment: "processed" },
    { ...q, rpc: "missing" },
  ])
    await assert.rejects(readAuthorities({ rpc, ...args }));
  assert.equal(count, 0);
});

test("wrong network, missing accounts, stale results and oversized reads fail the whole batch", async () => {
  let count = 0;
  await assert.rejects(
    readAuthorities({
      ...q,
      rpc: async () => {
        count++;
        return authorityDevnet;
      },
    }),
    /genesis/,
  );
  assert.equal(count, 1);
  const rows = [qavvi.account, usdc.account, null, null];
  for (const response of [
    observed([qavvi.account, null, null, null]),
    observed([qavvi.account]),
    observed(rows, usdc.slot - 1),
    observed(rows, String(usdc.slot)),
    observed([qavvi.account, { ...usdc.account, space: 1 }, null, null]),
    observed([
      {
        ...qavvi.account,
        data: ["x".repeat(maxAuthoritySnapshotBytes), "base64"],
      },
      usdc.account,
      null,
      null,
    ]),
    {},
  ])
    await assert.rejects(
      readAuthorityBatch({
        addresses: [q.address, u.address],
        minContextSlot: usdc.slot,
        rpc: async (method) =>
          method === "getGenesisHash" ? authorityMainnet : response,
      }),
    );
  await assert.rejects(
    readAuthorities({
      ...v,
      rpc: async (method) =>
        method === "getGenesisHash"
          ? authorityDevnet
          : observed([vault.account, null], vault.slot),
    }),
  );
});

test("HTTPS adapter pins JSON-RPC IDs, disables redirects and never follows methods outside the reader", async () => {
  const calls = [];
  const rpc = authorityRpc(async (endpoint, request) => {
    const body = JSON.parse(request.body);
    calls.push({ endpoint, request, body });
    const result =
      body.method === "getGenesisHash"
        ? authorityMainnet
        : observed([qavvi.account, null]);
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  });
  const { snapshot } = await readAuthorities({ ...q, rpc });
  assert.deepEqual(snapshot, qavvi);
  await assert.rejects(rpc("sendTransaction", []), /Unsupported/);
  assert.equal(calls.length, 2);
  for (const { endpoint, request, body } of calls) {
    assert.equal(endpoint, "https://api.mainnet-beta.solana.com/");
    assert.equal(request.cache, "no-store");
    assert.equal(request.credentials, "omit");
    assert.equal(request.redirect, "error");
    assert.equal(request.referrerPolicy, "no-referrer");
    assert.equal(request.method, "POST");
    assert.ok(request.signal instanceof AbortSignal);
    assert.equal(body.jsonrpc, "2.0");
  }
  assert.notEqual(calls[0].body.id, calls[1].body.id);
});

test("HTTPS reader rejects unsafe URLs, corrupt envelopes, credential-bearing errors and canceled reads", async () => {
  for (const endpoint of [
    "http://example.test",
    "https://user@rpc.example",
    "https://rpc.example/#fragment",
    "bad",
    "file:///abc",
  ])
    assert.throws(() => authorityRpc(fetch, endpoint), /HTTPS/);
  const endpoint = "https://rpc.invalid/?key=private";
  for (const broken of [
    () => {
      throw Error(endpoint);
    },
    () => Response.json({ message: "private" }, { status: 401 }),
    () => Response.json({ jsonrpc: "2.0", id: 123, result: "wrong id" }),
    (id) =>
      Response.json({
        jsonrpc: "2.0",
        id,
        result: "value",
        error: { message: "private" },
      }),
    (id) => Response.json({ jsonrpc: "2.0", id }),
    (id) => Response.json({ jsonrpc: "1.0", id, result: "value" }),
    () => new Response(Buffer.of(0xff)),
    () => new Response("private"),
  ]) {
    const rpc = authorityRpc(
      async (_, request) => broken(JSON.parse(request.body).id),
      endpoint,
    );
    await assert.rejects(rpc("getGenesisHash", []), {
      message: "Could not read Solana account data from this RPC endpoint.",
    });
  }
  let count = 0;
  const rpc = authorityRpc(
    async () => {
      count++;
    },
    endpoint,
    AbortSignal.abort("private"),
  );
  await assert.rejects(rpc("getGenesisHash", []), /canceled/);
  assert.equal(count, 0);
});

test("reader bounds both advertised and actual streamed bytes, cancels oversized responses", async () => {
  let canceled = 0;
  for (const declared of [true, false]) {
    const rpc = authorityRpc(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              if (!declared) {
                controller.enqueue(new Uint8Array(maxAuthoritySnapshotBytes));
                controller.enqueue(Uint8Array.of(1));
              }
            },
            cancel() {
              canceled++;
            },
          }),
          {
            headers: declared
              ? { "content-length": String(maxAuthoritySnapshotBytes + 1) }
              : {},
          },
        ),
    );
    await assert.rejects(rpc("getMultipleAccounts", []), /4 MiB/);
  }
  assert.equal(canceled, 2);
});
