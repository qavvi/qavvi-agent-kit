import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const path = (file) => fileURLToPath(new URL(file, import.meta.url));
const cli = path("../cli/vector-settlement.mjs");
const wire = path("./fixtures/vector/06-swap.json");
const record = path("../examples/quantum-readiness/evidence/rpc/06-swap.json");
const args = [
  wire,
  "--state",
  path("./fixtures/vector/06-swap-prior.json"),
  "--policy",
  path("./fixtures/vector/06-swap-policy.json"),
  "--output-decimals",
  "6",
  "--max-fee",
  "5000",
  "--max-payer-debit",
  "1513950",
];
const offline = [...args, "--record", record];

function run(parameters, source = "globalThis.fetch = () => process.exit(99)") {
  const preload =
    "data:text/javascript;base64," + Buffer.from(source).toString("base64");
  const result = spawnSync(
    process.execPath,
    ["--import", preload, cli, ...parameters],
    {
      encoding: "utf8",
      timeout: 15000,
    },
  );
  assert.ifError(result.error);
  return result;
}

test("the settlement command runs offline with independent signed JSON and binary inputs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-vector-settlement-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = join(dir, "signed.bin");
  const signed = JSON.parse(readFileSync(wire, "utf8"));
  writeFileSync(bytes, Buffer.from(signed.transaction[0], "base64"));
  const a = run(offline);
  const b = run([bytes, ...offline.slice(1)]);
  for (const result of [a, b]) {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr, "");
    const report = JSON.parse(result.stdout);
    assert.equal(report.transactionId, signed.signature);
    assert.equal(report.outputUnits, "99144");
    assert.equal(report.rpcFinalized, false);
    assert.equal(report.finalityVerified, false);
  }
  assert.equal(a.stdout, b.stdout);
  const contradictory = join(dir, "wrong.json");
  writeFileSync(
    contradictory,
    JSON.stringify({ ...signed, signature: "wrong" }),
  );
  assert.equal(run([contradictory, ...offline.slice(1)]).status, 2);
  writeFileSync(bytes, Buffer.alloc(4097));
  assert.equal(run([bytes, ...offline.slice(1)]).status, 2);
});

test("check the signed input and independent swap result before losing any JSON fields", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-vector-record-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "private.json");
  for (const source of [wire, record]) {
    const text = JSON.stringify(JSON.parse(readFileSync(source)));
    for (const edited of [
      text.replace('"transaction":', '"transact\\u0069on":null,"transaction":'),
      text.replace("{", '{"transactionId":"private",'),
      text.replace("{", '{"result":null,'),
    ]) {
      assert.notEqual(edited, text);
      writeFileSync(file, edited);
      const result = run(offline.map((arg) => (arg === source ? file : arg)));
      assert.equal(result.status, 2);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /private/);
    }
  }
  writeFileSync(file, "null");
  assert.equal(run([...args, "--record", file]).status, 3);
});

test("rounded inner instruction fields cannot stand in for exact indexes or depth", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-vector-cpi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "cpi.json");
  const original = JSON.parse(readFileSync(record));
  const text = JSON.stringify(original);
  for (const field of [
    /"index":1\b/,
    /"programIdIndex":\d+/,
    /"stackHeight":\d+/,
    /"accounts":\[\d+/,
  ]) {
    const edited = text.replace(field, "$&.00000000000000001");
    assert.notEqual(edited, text);
    assert.deepEqual(JSON.parse(edited), original);
    writeFileSync(file, edited);
    const result = run([...args, "--record", file]);
    assert.equal(result.status, 2, String(field));
    assert.equal(result.stdout, "");
  }
});

test("the CLI rejects ambiguous, incomplete, unsafe and unsupported options without leaking paths or calling the network", () => {
  const privatePath = "/not-a-real-file/should-stay-private";
  for (const parameters of [
    args,
    [...offline, "--live-devnet"],
    [...offline, "--max-fee", "4000"],
    [...args, "--record", privatePath],
    [...offline, "--endpoint", privatePath],
    offline.map((v) => (v === "6" ? "06" : v)),
    offline.map((v) => (v === "1513950" ? "1513949" : v)),
    [...args.slice(0, -2), "--live-devnet"],
  ]) {
    const result = run(parameters);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /reconciliation failed/);
    assert(!result.stderr.includes(privatePath));
    assert(!result.stderr.includes(record));
  }
});

test("live mode explicitly requests devnet and distinguishes unavailable RPC history", () => {
  const fake = (response) => `
    import { readFileSync } from "node:fs";
    globalThis.fetch = async (url, init) => {
      const {method,id} = JSON.parse(init.body);
      const result = method === "getGenesisHash" ?
        "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" :
        ${response};
      return Response.json({jsonrpc:"2.0",id,result});
    };`;
  const params = [...args, "--live-devnet"];
  const online = run(
    params,
    fake(`JSON.parse(readFileSync(${JSON.stringify(record)},"utf8"))`),
  );
  assert.equal(online.status, 0, online.stderr);
  assert.equal(JSON.parse(online.stdout).rpcFinalized, true);
  const missing = run(params, fake("null"));
  assert.equal(missing.status, 3);
  assert.equal(missing.stdout, "");
  assert.match(missing.stderr, /No finalized devnet record/);
});
