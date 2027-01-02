import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectVectorCompute as inspect } from "qavvi-agent-kit/solana/vector";

const path = (name) => fileURLToPath(new URL(name, import.meta.url));
const json = (name) => JSON.parse(readFileSync(path(name), "utf8"));
const root = "../examples/quantum-readiness/";
const archive = (name) => root + "evidence/rpc/" + name + ".json";
const benchmark = json(root + "benchmarks/first-vector-536145689.json");
const initial = json(archive("02-transfer"));
const vector = "DbtwJUKgyCDmYds6k1137Pq28hX9g12LtfCWLkDHAzib";
const falcon = "BaBGKiGZxNxfSfeRTFHyYWh15m11bqEj4Dj6eRhhFqfU";
const xmss = "8g1iFffdk1rijdWT6dCTbnAdzB3FSc3bzeLAiUKcTrEp";
const mlDsa = "6LoEpAAt7gL7o3QznFTBeCSAhMLWWhUShPsfvy1QjhFh";
const ata = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
});

function check(record, transactionId, units, verificationUnits, stages) {
  const result = inspect(record);
  assert.equal(result.transactionId, transactionId);
  assert.equal(result.slot, Number(record.slot));
  assert.equal(result.limit, 1_400_000);
  assert.equal(result.units, units);
  assert.equal(result.remaining, 1_400_000 - units);
  assert.equal(result.verificationUnits, verificationUnits);
  assert.deepEqual(
    result.stages,
    stages.map(([programId, stage, units, scheme = null], index) => ({
      index,
      programId,
      stage,
      scheme,
      units,
    })),
  );
  assert.equal(result.envelopeVerified, true);
  assert.equal(result.signaturesChecked, false);
  assert.equal(result.instructionsBound, false);
  assert.equal(result.executionSource, "rpc");
  assert.equal(result.executionVerified, false);
  assert.equal(result.finalityVerified, false);
  return result;
}

function checkArchive(name, units, verificationUnits, stages) {
  const { signature } = json("./fixtures/vector/" + name + ".json");
  return check(
    json(archive(name)),
    signature,
    units,
    verificationUnits,
    stages,
  );
}

test("First Vector saved 891 CU in Falcon verification with unchanged Vector overhead", () => {
  const overhead = [
    [vector, "advance", 1171],
    [vector, "passthrough", 3481],
  ];
  const first = checkArchive("02-transfer", 167_950, 163_298, [
    [falcon, "verify", 163_298, "Falcon-512"],
    ...overhead,
  ]);
  const best = check(benchmark.raw, benchmark.signature, 167_059, 162_407, [
    [falcon, "verify", 162_407, "Falcon-512"],
    ...overhead,
  ]);
  assert.equal(best.units, benchmark.score);
  assert.equal(first.units - best.units, 891);
  assert.equal(first.verificationUnits - best.verificationUnits, 891);
});

test("swap counts each outer setup and the nested Raydium work exactly once", () => {
  checkArchive("06-swap", 233_797, 172_918, [
    [ata, "setup", 13_512],
    [ata, "setup", 15_016],
    [falcon, "verify", 172_918, "Falcon-512"],
    [vector, "advance", 1744],
    [vector, "passthrough", 30_607],
  ]);
});

test("both verification instructions count in each payment across the XMSS rotation", () => {
  checkArchive("07-airlock", 235_760, 209_999, [
    [falcon, "verify", 173_328, "Falcon-512"],
    [xmss, "verify", 36_671, "XMSS"],
    [vector, "advance", 1826],
    [vector, "passthrough", 23_935],
  ]);
  checkArchive("08-rotation", 1_158_154, 36_673, [
    [xmss, "verify", 36_673, "XMSS"],
    [vector, "advance", 2065],
    [vector, "passthrough", 430_787],
    [vector, "migration", 505_750],
    [vector, "migration", 182_879],
  ]);
  checkArchive("08-proof", 457_856, 432_136, [
    [falcon, "verify", 173_039, "Falcon-512"],
    [mlDsa, "verify", 259_097, "ML-DSA-44"],
    [vector, "advance", 1785],
    [vector, "passthrough", 23_935],
  ]);
});

test("requires a successful, unexpired v1 Vector transaction with an intact payer signature", () => {
  const signature = inspect(initial).transactionId;
  assert.deepEqual(
    inspect({ ...initial, signature, transactionId: signature }),
    inspect(initial),
  );
  const wire = Buffer.from(initial.transaction[0], "base64");
  wire[wire.length - 1] ^= 1;
  for (const record of [
    null,
    benchmark,
    json(archive("01-join")),
    { ...initial, transaction: [wire.toString("base64"), "base64"] },
    { ...initial, version: 0 },
    { ...initial, signature: benchmark.signature },
    { ...initial, signature, transactionId: benchmark.signature },
    { ...initial, result: null },
    { ...initial, jsonrpc: "2.0" },
    { ...initial, error: { code: -1 } },
    { ...initial, slot: 535_977_681 },
    { ...initial, slot: 1.5 },
    { ...initial, meta: null },
    {
      ...initial,
      meta: {
        ...initial.meta,
        loadedAddresses: { readonly: [vector], writable: [] },
      },
    },
    { ...initial, meta: { ...initial.meta, err: "AccountInUse" } },
    { ...initial, meta: { ...initial.meta, error: "AccountInUse" } },
    { ...initial, meta: { ...initial.meta, status: { Err: "AccountInUse" } } },
  ])
    assert.throws(() => inspect(record));
});

test("Vector compute checks the signed byte limit independently of the logs", () => {
  const record = structuredClone(initial);
  record.meta.loadedAccountsDataSize = 64 * 1024 * 1024;
  assert.deepEqual(inspect(record), inspect(initial));
  record.meta.loadedAccountsDataSize++;
  assert.throws(() => inspect(record), /signed byte limit/);
});

test("rejects reported totals that disagree with the logs or exceed the signed budget", () => {
  for (const computeUnitsConsumed of [
    undefined,
    0,
    167_949,
    "167951",
    1_400_001,
  ]) {
    const meta = { ...initial.meta, computeUnitsConsumed };
    assert.throws(() => inspect({ ...initial, meta }));
  }
  for (const [index, from, to] of [
    [1, "1400000", "1400001"],
    [4, "1236702", "1236701"],
    [9, "1235531", "1235532"],
    [9, "3481", "3480"],
  ]) {
    const record = structuredClone(initial);
    const lines = record.meta.logMessages;
    lines[index] = lines[index].replace(from, to);
    assert.throws(() => inspect(record), from);
  }
});

test("rejects reordered, partial and contradictory program invocations", () => {
  const logs = initial.meta.logMessages;
  for (const [what, edit] of [
    [
      "wrong outer program",
      (l) =>
        l.splice(0, 3, ...logs.slice(0, 3).map((s) => s.replace(falcon, xmss))),
    ],
    ["missing charge", (l) => l.splice(1, 1)],
    ["duplicate charge", (l) => l.splice(2, 0, logs[1])],
    [
      "charge belongs to another program",
      (l) => (l[1] = l[1].replace(falcon, vector)),
    ],
    [
      "program text instead of a charge",
      (l) => (l[1] = "Program log: " + logs[1]),
    ],
    ["nesting skips a level", (l) => (l[7] = l[7].replace("[2]", "[3]"))],
    ["wrong nested return", (l) => (l[8] = logs[5])],
    ["missing nested return", (l) => l.splice(8, 1)],
    ["truncated", (l) => l.pop()],
    ["extra invocation", (l) => l.push(...logs.slice(0, 3))],
  ]) {
    const record = structuredClone(initial);
    edit(record.meta.logMessages);
    assert.throws(() => inspect(record), what);
  }
});

test("program output cannot impersonate runtime charges or inflate parent cost", () => {
  const record = structuredClone(initial);
  const lines = record.meta.logMessages;
  lines.splice(1, 0, "Program log: " + lines[1]);
  assert.deepEqual(inspect(record), inspect(initial));
  const airlock = json(archive("07-airlock"));
  const logs = airlock.meta.logMessages;
  const i = logs.findIndex((s) => s.includes("consumed 18347 of"));
  assert.ok(i >= 0);
  // The outer instruction reports 23,935 inclusive of this child.
  logs[i] = logs[i].replace("18347", "23936");
  assert.throws(() => inspect(airlock));
});

function runVector(...args) {
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript,globalThis.fetch=()=>process.exit(99)",
      path("../cli/vector.mjs"),
      ...args,
    ],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.ifError(result.error);
  return result;
}

test("Vector CLI checks the original transaction JSON before using the wire or compute logs", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-vector-input-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "test.json");
  const text = JSON.stringify(initial);
  for (const edited of [
    text.replace('"transaction":', '"transact\\u0069on":null,"transaction":'),
    text.replace("{", '{"transactionId":"private",'),
    text.replace('"version":1', '"version":1.00000000000000001'),
  ]) {
    assert.notEqual(edited, text);
    writeFileSync(file, edited);
    for (const mode of ["inspect", "compute"]) {
      const result = runVector(mode, file);
      assert.equal(result.status, 2, mode);
      assert.equal(result.stdout, "");
      assert.ok(!result.stderr.includes(file));
      assert.doesNotMatch(result.stderr, /private/);
    }
  }
});

test("compute CLI works offline and refuses incomplete input or extra arguments", () => {
  const run = (...args) => runVector("compute", ...args);
  const file = path(archive("06-swap"));
  const result = run(file);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(
    JSON.parse(result.stdout),
    inspect(json(archive("06-swap"))),
  );
  assert.equal(run(file, "--max-cu", "233797").status, 0);
  const above = run(file, "--max-cu", "233796");
  assert.equal(above.status, 1);
  assert.match(above.stderr, /233797 CU/);
  assert.equal(JSON.parse(above.stdout).units, 233797);
  for (const args of [
    [path("./fixtures/vector/06-swap.json")],
    [file, file],
    [file, "--max-cu", "1.5"],
    [file, "--max-cu", "1400001"],
    [file, "--max-cu", "1", "--max-cu", "2"],
  ]) {
    const failed = run(...args);
    assert.equal(failed.status, 2);
    assert.equal(failed.stdout, "");
    assert.ok(!failed.stderr.includes(args[0]));
  }
});
