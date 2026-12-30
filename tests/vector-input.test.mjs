import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const path = (s) => fileURLToPath(new URL(s, import.meta.url));
const vector = (s) => path("./fixtures/vector/" + s + ".json");
const history = (s) => path("./fixtures/vector-history/" + s + ".json");
const read = (s) => JSON.parse(readFileSync(s, "utf8"));
const compact = (s) => JSON.stringify(read(s));

function temporary(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-vector-pins-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "private-pin.json");
}

function check([cmd, ...args], status = 2) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript,globalThis.fetch=()=>process.exit(99)",
      path("../cli/" + cmd + ".mjs"),
      ...args,
    ],
    { encoding: "utf8", timeout: 10000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, status, cmd + " " + result.stderr);
  if (!status) return JSON.parse(result.stdout);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /failed/);
  assert.doesNotMatch(result.stderr, /private-pin|[A-Za-z0-9]{32}/);
}

const swap = vector("06-swap");
const state = vector("06-swap-prior");
const policy = vector("06-swap-policy");
const rpc = path("../examples/quantum-readiness/evidence/rpc/06-swap.json");
const pins = ["--state", state, "--policy", policy];
const limits = [
  "--output-decimals",
  "6",
  "--max-fee",
  "5000",
  "--max-payer-debit",
  "1513950",
];

for (const command of [
  ["quantum", "verify", rpc, ...pins],
  ["vector", "swap", swap, ...pins],
  ["vector-settlement", swap, ...pins, ...limits, "--record", rpc],
]) {
  test(
    command[0] +
      " rejects conflicting swap pins even if the last value matches",
    (t) => {
      const file = temporary(t);
      check(command, 0);
      for (const [input, field, alias] of [
        [state, "previousNonce", "previousNonc\\u0065"],
        [policy, "minOutputUnits", "minOutputUnits"],
      ]) {
        const text = compact(input);
        const edited = text.replace(
          '"' + field + '":',
          '"' + alias + '":"private-pin",$&',
        );
        assert.notEqual(edited, text);
        assert.deepEqual(JSON.parse(edited), read(input));
        writeFileSync(file, edited);
        check(command.map((v) => (v === input ? file : v)));
      }
    },
  );
}

test("ambiguous key and state files fail before a devnet request", (t) => {
  const file = temporary(t);
  const keys = compact(vector("08-proof-keys"));
  writeFileSync(file, keys.replace('"scheme":', '"scheme":"private-pin",$&'));
  check(["vector", "signatures", vector("08-proof"), "--keys", file]);
  writeFileSync(file, compact(state).replace('"vector":', '"vector":null,$&'));
  check([
    "vector-settlement",
    swap,
    "--state",
    file,
    "--policy",
    policy,
    ...limits,
    "--live-devnet",
  ]);
});

test("history checks raw XMSS counters and nested payment limits independently", (t) => {
  const file = temporary(t);
  const chain = [
    "vector",
    "history",
    ...["swap", "before", "change", "after"].map(history),
  ];
  const prior = history("state");
  const rules = history("policy");
  const args = [...chain, "--state", prior, "--policy", rules];
  assert.equal(check(args, 0).paymentsBound, true);
  for (const [input, edited] of [
    [prior, compact(prior).replace('"minimumLeaf":0', '"minimumLeaf":1e-500')],
    [prior, compact(prior).replace('"minimumLeaf":0', '"minimumLeaf":-0')],
    [rules, compact(rules).replace('"lamports":', '"lamport\\u0073":"1",$&')],
  ]) {
    assert.notEqual(edited, compact(input));
    writeFileSync(file, edited);
    check(args.map((v) => (v === input ? file : v)));
  }
});

test("checkpoint checks the original account numbers and accepts an RPC envelope or bare result", (t) => {
  const file = temporary(t);
  const snapshot = read(
    path("../examples/quantum-readiness/evidence/10-snapshot.json"),
  );
  const address = read(vector("07-airlock-keys"))[1].vector;
  const value = snapshot.value[snapshot.addresses.indexOf(address)];
  const command = ["vector", "checkpoint", address, file];
  const bare = JSON.stringify({
    context: { slot: Number(snapshot.slot) },
    value,
  });
  writeFileSync(file, bare);
  const expected = check(command, 0);
  // A rent-exempt account may include an ignored u64 sentinel above 2^53.
  const full =
    '{"jsonrpc":"2.0","id":1,"result":' +
    bare
      .replace('"18446744073709551615"', "18446744073709551615")
      .replace('"21968"', "21968") +
    "}";
  writeFileSync(file, full);
  assert.deepEqual(check(command, 0), expected);
  writeFileSync(file, '{"result":' + bare + "}");
  assert.deepEqual(check(command, 0), expected);
  for (const edited of [
    full.replace('"result":', '"result":null,$&'),
    full.replace('"value":', '"val\\u0075e":null,$&'),
    full.replace(/"slot":\d+/, "$&.00000000000000001"),
    full.replace(/"space":\d+/, "$&.00000000000000001"),
    full.replace('"result":', '"context":{"slot":1},$&'),
    full.replace('"result":', '"value":null,$&'),
    full.replace('"2.0"', '"1.0"'),
    full.replace('"context":', '"error":null,$&'),
    full.replace('"context":', '"result":null,$&'),
    bare.replace("{", '{"error":null,'),
    bare.replace("{", '{"unused":' + "[".repeat(32) + "]".repeat(32) + ","),
  ]) {
    assert.notEqual(edited, full);
    assert.notEqual(edited, bare);
    writeFileSync(file, edited);
    check(command);
  }
});

test("only checkpoint accepts a complete pair of canonical slot bounds", (t) => {
  const file = temporary(t);
  const snapshot = read(
    path("../examples/quantum-readiness/evidence/10-snapshot.json"),
  );
  const address = read(vector("07-airlock-keys"))[1].vector;
  const value = snapshot.value[snapshot.addresses.indexOf(address)];
  const slot = Number(snapshot.slot);
  const command = ["vector", "checkpoint", address, file];
  const result = { context: { slot }, value };
  const bounds = ["--first-slot", String(slot), "--last-slot", String(slot)];
  writeFileSync(file, JSON.stringify(result));
  const expected = check(command, 0);
  writeFileSync(file, JSON.stringify({ jsonrpc: "2.0", id: 1, result }));
  assert.deepEqual(check([...command, ...bounds], 0), expected);
  for (const flags of [
    bounds.slice(0, 2),
    bounds.slice(2),
    [...bounds, ...bounds],
    ["--first-slot", "1", "--last-slot", String(slot - 1)],
    ["--first-slot", "01", "--last-slot", String(slot)],
    ["--first-slot", "1e2", "--last-slot", String(slot)],
    ["--first-slot", "1", "--last-slot", "9007199254740992"],
  ])
    check([...command, ...flags]);
  check(["vector", "compute", rpc, ...bounds]);
  check(["vector", "swap", swap, ...pins, ...bounds]);
});

test(
  "Vector does not wait for a writer on a named pipe",
  { skip: process.platform === "win32" },
  (t) => {
    const file = temporary(t);
    execFileSync("mkfifo", [file]);
    check(["vector", "verify", swap, "--state", file]);
  },
);
