import assert from "node:assert/strict";
import test from "node:test";
import { corroborate } from "../examples/solana/authority-watch/corroborate.mjs";
import { createAuthorityLock } from "../src/capsules/authority-lock.js";
import mint from "./fixtures/authorities/qavvi.json" with { type: "json" };
import qday from "./fixtures/authorities/qday.json" with { type: "json" };

// Synthetic mainnet responses reuse a small test program and its correct PDA.
const slot = Number(qday.slot);
const row = index => {
  const { owner, executable, data, space } = qday.value[index];
  return { owner, executable, data, space: Number(space) };
};
const rows = [{ ...mint, slot }, {
  ...mint, address: qday.addresses[0], slot, account: row(0), programData: row(1),
}];
const { text, sha256 } = createAuthorityLock(rows, { addresses: rows.map(r => r.address) });
const endpoints = ["https://one.invalid/secret", "https://two.invalid/?key=secret"];
const now = () => Math.floor(Date.now() / 1000);
const flip = (account, offset, mask = 1) => {
  const data = Buffer.from(account.data[0], "base64");
  data[offset] ^= mask;
  account.data[0] = data.toString("base64");
};

async function run(modify = () => {}, options = {}) {
  const calls = [[], []];
  const time = now();
  const fetcher = async (url, init) => {
    const i = endpoints.indexOf(url);
    const { id, method, params } = JSON.parse(init.body);
    calls[i].push({ method, params, redirect: init.redirect, signal: init.signal });
    const result = {
      getGenesisHash: mint.genesisHash,
      getMultipleAccounts: { context: { slot: slot + i }, value: [
        mint.account, rows[1].account, null, rows[1].programData,
      ] },
      getBlockTime: time,
    }[method];
    const body = { jsonrpc: "2.0", id, result: structuredClone(result) };
    return modify(i, method, body) ?? Response.json(body);
  };
  const result = await corroborate({ text, sha256, endpoints, fetcher, ...options });
  assert.equal(result.consensusVerified, false);
  assert.match(result.boundary, /do not guarantee independent providers or consensus/);
  assert.doesNotMatch(JSON.stringify(result), /invalid\/|https:|secret/);
  return { result, calls };
}

test("both providers check the exact same pin and their own exact finalized slot", async () => {
  const { result, calls } = await run();
  assert.equal(result.matched, true);
  assert.equal(result.slotSkew, 1);
  assert.deepEqual(result.observations.map(o => o.slot), [slot, slot + 1]);
  for (const [i, records] of calls.entries()) {
    assert.deepEqual(records.map(v => v.method), ["getGenesisHash", "getMultipleAccounts", "getBlockTime"]);
    assert.ok(records.every(v => v.redirect === "error" && v.signal instanceof AbortSignal));
    assert.deepEqual(records[1].params[1], { commitment: "finalized", encoding: "base64", minContextSlot: slot });
    assert.deepEqual(records[2].params, [slot + i]);
  }
  assert.deepEqual(calls[0][1].params, calls[1][1].params);
});

test("wrong pin, duplicate hosts, credential syntax or missing fetch fail before any RPC", async () => {
  for (const options of [
    { sha256: "0".repeat(64) }, { fetcher: undefined }, { endpoints: endpoints.slice(1) },
    ...["http://other.invalid", "https://ONE.INVALID.:99/a", "https://user:secret@other.invalid",
      "https://other.invalid/#secret"].map(url => ({ endpoints: [endpoints[0], url] })),
  ]) {
    const { result, calls } = await run(undefined, options);
    assert.equal(result.reason, "invalid-config");
    assert.deepEqual(calls, [[], []]);
  }
});

test("one changed program or two agreeing on changed code fail, as does incomplete coverage", async () => {
  for (const both of [false, true]) {
    const { result } = await run((i, method, body) => {
      if ((both || i === 1) && method === "getMultipleAccounts") flip(body.result.value[3], 100);
    });
    assert.equal(result.reason, "drift");
    assert.deepEqual(result.observations.map(o => o.changes), [both ? 1 : 0, 1]);
  }
  const { result } = await run((i, method, body) => {
    if (!i && method === "getMultipleAccounts") flip(body.result.value[0], 166, 64);
  });
  assert.equal(result.reason, "incomplete");
});

test("skew, freshness and same-slot clock disagreement each close the gate", async () => {
  for (const [delta, offset, reason] of [
    [32, 0, "matched"], [33, 0, "slot-skew"], [0, 0, "matched"], [0, -1, "clock-conflict"],
    [1, -121, "stale"], [1, 60, "stale"], [-1, 0, "unavailable"],
  ]) {
    const { result } = await run((i, method, body) => {
      if (!i) return;
      if (method === "getMultipleAccounts") body.result.context.slot = slot + delta;
      if (method === "getBlockTime") body.result += offset;
    });
    assert.equal(result.reason, reason);
    assert.equal(result.matched, reason === "matched");
  }
});

test("a failed provider, wrong chain or untrustworthy clock is never retried or echoed", async () => {
  for (const modify of [
    body => { body.id = "secret"; }, body => { body.error = "secret"; },
    body => { body.result = null; }, body => { body.result = String(now()); },
    body => { body.extra = "x".repeat(1024); },
    () => new Response("secret", { status: 502 }),
    () => { throw Error(endpoints[1]); },
  ]) {
    const { result, calls } = await run((i, method, body) => {
      if (i && method === "getBlockTime") return modify(body);
    });
    assert.equal(result.reason, "unavailable");
    assert.equal(calls[1].length, 3);
  }
  const { result, calls } = await run((i, method, body) => {
    if (i && method === "getGenesisHash") body.result = "secret";
  });
  assert.equal(result.reason, "unavailable");
  assert.equal(calls[1].length, 1);
});

test("cancellation closes the gate even when a transport ignores abort", async () => {
  const controller = new AbortController();
  const fetcher = () => {
    queueMicrotask(() => controller.abort("secret"));
    return new Promise(() => {});
  };
  const { result } = await run(undefined, { fetcher, signal: controller.signal });
  assert.equal(result.reason, "unavailable");
});

test("the shared deadline bounds an unresponsive provider", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = run(undefined, { fetcher: () => new Promise(() => {}) });
  t.mock.timers.tick(12_000);
  const { result } = await pending;
  assert.equal(result.matched, false);
  assert.equal(result.reason, "unavailable");
});
