import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import * as sdk from "qavvi-agent-kit/solana/readiness";

const fromRepo = (name) => new URL("../" + name, import.meta.url);
const load = (name) => JSON.parse(readFileSync(fromRepo(name), "utf8"));
const run = load("benchmarks/edgenet-001.json");
const [legacy, native] = run.attempts;
const swap = load("examples/solana/edgenet-ml-dsa-swap.json");
const cli = fileURLToPath(fromRepo("cli/readiness.mjs"));
const bytes = (record) => Buffer.from(record.transaction[0], "base64");

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected RPC request"),
  );
});

test("read-only wrapper's public functions match the TypeScript re-exports", () => {
  const declaration = (name) =>
    readFileSync(fromRepo("src/capsules/" + name + ".d.ts"), "utf8");
  const root = declaration("readiness");
  const declarations = [root];
  for (const [, name] of root.matchAll(
    /export\s+\*\s+from\s+["']\.\/(readiness-[\w-]+)\.js["']/g,
  ))
    declarations.push(declaration(name));
  const names = declarations.flatMap((text) =>
    [...text.matchAll(/export\s+(?:declare\s+)?function\s+(\w+)/g)].map(
      (match) => match[1],
    ),
  );
  assert.deepEqual(Object.keys(sdk).sort(), names.sort());
  assert.equal("rehearseEdgenetTransfer" in sdk, false);
  assert.equal(typeof sdk.lookupEdgenetExecution, "function");
  assert.equal(typeof sdk.benchmarkEdgenet, "function");
});

test("local policies recompute signer and size checks and keep only eligible test amounts", () => {
  const legacyWire = sdk.signedBytesFromRecord(legacy.record);
  const nativeWire = sdk.signedBytesFromRecord(native.record);
  const swapWire = sdk.signedBytesFromRecord(swap.record);
  assert.equal(sdk.rehearsalAmount(legacyWire), 1_000_000);
  assert.equal(sdk.rehearsalAmount(nativeWire), 1_000_000);
  for (const record of [swap.record, swap.setup, run.funding.record])
    assert.equal(sdk.rehearsalAmount(bytes(record)), null);
  const classic = sdk.assessReadiness(legacyWire, {
    minFreeBytes: 4295,
    requireMlDsa44: true,
  });
  assert.deepEqual(classic.issues, ["insufficient-room", "ed25519-present"]);
  assert.equal(classic.passesPolicy, false);
  const policy = { minFreeBytes: 414, requireMlDsa44: true };
  const checked = sdk.assessReadiness(swapWire, policy);
  assert.equal(checked.inspection.projection.remainingBytes, 414);
  assert.deepEqual(checked.policy, policy);
  assert.ok(checked.passesPolicy);
  assert.deepEqual(
    sdk.assessReadiness(swapWire, { minFreeBytes: 415 }).issues,
    ["insufficient-room"],
  );
  assert.equal(
    sdk.assessReadiness(nativeWire, { requireMlDsa44: true }).inspection
      .transactionId,
    native.transactionId,
  );
  for (const bad of [
    null,
    [],
    { minFreeBytes: -1 },
    { minFreeBytes: 8193 },
    { minFreeBytes: 0.5 },
    { requireMlDsa44: 1 },
    { passesPolicy: true },
  ])
    assert.throws(() => sdk.assessReadiness(nativeWire, bad));
  nativeWire[nativeWire.length - 1] ^= 1;
  assert.throws(() => sdk.assessReadiness(nativeWire));
  assert.throws(() => sdk.rehearsalAmount(nativeWire));
});

test("record decoding accepts only bounded canonical base64 and gives no authority to verdict fields", () => {
  const [base64] = legacy.record.transaction;
  const record = {
    ...legacy.record,
    passesPolicy: true,
    inspection: { ed25519: 0 },
  };
  assert.deepEqual(
    sdk.signedBytesFromRecord(record),
    Uint8Array.from(bytes(record)),
  );
  assert.equal(
    sdk.assessReadiness(sdk.signedBytesFromRecord(record), {
      requireMlDsa44: true,
    }).passesPolicy,
    false,
  );
  for (const transaction of [
    null,
    [base64],
    [base64, "json"],
    [base64, "base64", 0],
    [base64 + "\n", "base64"],
    [base64.replace(/=+$/, ""), "base64"],
    ["", "base64"],
    ["***", "base64"],
    [Buffer.alloc(8193).toString("base64"), "base64"],
  ])
    assert.throws(() => sdk.signedBytesFromRecord({ transaction }));
  assert.throws(() => sdk.signedBytesFromRecord(run));
});

// Disable network in every child. Explicit read tests get an in-memory RPC
// with only the three permitted methods. Unexpected requests exit distinctly.
const offline = "globalThis.fetch = () => process.exit(97);";
const mock = `
import { readFileSync } from "node:fs";
const row = JSON.parse(readFileSync("native.json", "utf8"));
let pinned=false;
globalThis.fetch = async (url, init) => {
  const {method,id,jsonrpc,params} = JSON.parse(init.body);
  if(url!=="https://edgenet.solana.com" || init.redirect!=="error") process.exit(97);
  let result;
  if(method==="getGenesisHash") {
    result=${JSON.stringify(run.genesisHash)};
    pinned=true;
  } else if (method==="getTransaction" && pinned) {
    if(params[0]!==${JSON.stringify(native.transactionId)} || params[1].commitment!=="finalized")process.exit(97);
    result=row;
  } else if (method==="simulateTransaction" && pinned) {
    const wire=Buffer.from(row.transaction[0],"base64");
    wire.fill(0,wire.length-2420);
    if(params[0]!==wire.toString("base64") || params[1].sigVerify!==false ||
      params[1].replaceRecentBlockhash!==true)process.exit(97);
    result={context:{slot:43},value:{err:"AccountNotFound",unitsConsumed:0}};
  } else process.exit(97);
  return Response.json({id,jsonrpc,result});
};`;

function directory(t) {
  const cwd = mkdtempSync(join(tmpdir(), "qavvi-readiness-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const put = (name, content) =>
    writeFileSync(
      join(cwd, name),
      Buffer.isBuffer(content) ? content : JSON.stringify(content),
    );
  put("native.bin", bytes(native.record));
  put("legacy.bin", bytes(legacy.record));
  put("native.json", native.record);
  put("swap.json", swap.record);
  put("setup.json", swap.setup);
  const invoke = (args, expected, preload = offline) => {
    const child = spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript," + encodeURIComponent(preload),
        cli,
        ...args,
      ],
      { cwd, encoding: "utf8", timeout: 15_000 },
    );
    assert.ifError(child.error);
    assert.equal(child.status, expected, child.stderr);
    if (expected === 2) {
      assert.equal(child.stdout, "");
      assert.doesNotMatch(child.stderr, /sentinel|privateKey|secretKey/);
      return;
    }
    assert.equal(child.stderr, "");
    if (args[0] === "--help") return child.stdout;
    const report = JSON.parse(child.stdout);
    assert.equal(report.ok, expected === 0);
    return report;
  };
  return { cwd, put, invoke };
}

test("CLI accepts a binary wire, a raw result or a separately matched pair offline", (t) => {
  const { invoke } = directory(t);
  assert.match(invoke(["--help"], 0), /offline/i);
  const raw = invoke(["legacy.bin"], 0);
  assert.equal(raw.format, "legacy");
  assert.equal(raw.transactionId, legacy.transactionId);
  assert.equal(raw.execution, undefined);
  const checked = invoke(
    [
      "native.bin",
      "--record",
      "native.json",
      "--require-replay",
      "--require-ml",
    ],
    0,
  );
  assert.equal(checked.transactionId, native.transactionId);
  assert.equal(checked.execution.verification, "system-transfers");
  assert.equal(checked.execution.source, "snapshot");
  assert.equal(checked.execution.rpcFinalized, false);
  assert.equal(checked.execution.balanceReplayVerified, true);
  const exchange = invoke(
    ["swap.json", "--min-free", "414", "--require-replay"],
    0,
  );
  assert.equal(exchange.execution.verification, "edgenet-swap");
  assert.equal(exchange.mlDsa44, 2);
  assert.equal(exchange.execution.tokenTransfer.amount, swap.terms.tokenAmount);
});

const mainnetId =
  "4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF";
const devnetId =
  "2vgnz4zy1pyjqvpB3anprupHMDzvLtjyVHc14XP8JgecitYkyf5JCbJNwz6VKRyWXdqUAD1UaYELWgxgpWiLexJW";

test("a separate transaction ID binds the verified envelope across all four formats", () => {
  const records = [
    [legacy.record, legacy.transactionId],
    [load("examples/solana/public-payment/transaction.json"), mainnetId],
    [load("examples/quantum-readiness/evidence/rpc/06-swap.json"), devnetId],
    [native.record, native.transactionId],
  ];
  for (const [record, expectedTransactionId] of records) {
    const wire = bytes(record);
    const result = sdk.assessReadiness(wire, { expectedTransactionId });
    assert.equal(result.inspection.transactionId, expectedTransactionId);
    assert.equal(result.policy.expectedTransactionId, expectedTransactionId);
    assert.throws(
      () =>
        sdk.assessReadiness(wire, {
          expectedTransactionId:
            expectedTransactionId === mainnetId ? devnetId : mainnetId,
        }),
      /transaction ID/i,
    );
  }
  const wire = bytes(native.record);
  for (const expectedTransactionId of [
    undefined,
    null,
    "",
    native.transactionId.toUpperCase(),
    native.transactionId + " ",
    [native.transactionId],
  ])
    assert.throws(() => sdk.assessReadiness(wire, { expectedTransactionId }));
  const policy = {
    expectedTransactionId: swap.transactionId,
    get signerPlan() {
      delete this.expectedTransactionId;
      return undefined;
    },
  };
  assert.throws(() => sdk.assessReadiness(wire, policy), /transaction ID/i);
  // v2 uses a message ID. A matching ID must never skip signature checks.
  wire[wire.length - 1] ^= 1;
  assert.throws(() =>
    sdk.assessReadiness(wire, { expectedTransactionId: native.transactionId }),
  );
});

test("CLI pins a file to a separately known ID without upgrading execution evidence", (t) => {
  const { invoke, put } = directory(t);
  assert.match(invoke(["--help"], 0), /--expect-id/);
  put("mainnet.json", load("examples/solana/public-payment/transaction.json"));
  const main = invoke(
    ["mainnet.json", "--expect-id", mainnetId, "--require-replay"],
    0,
  );
  assert.equal(main.policy.expectedTransactionId, mainnetId);
  assert.equal(main.execution.rpcFinalized, false);
  assert.equal(main.execution.transfers[0].lamports, "47729801");
  const archived = load("examples/quantum-readiness/evidence/rpc/06-swap.json");
  put("devnet.json", archived);
  const args = ["devnet.json", "--expect-id", devnetId];
  assert.equal(invoke(args, 0).execution.verification, "reported-only");
  assert.equal(
    invoke([...args, "--require-replay"], 1).embeddedAuthorizationsChecked,
    false,
  );
  assert.equal(invoke([...args, "--wire-only"], 0).execution, undefined);
  // A different genuine transaction can pass the same local balance policy.
  const pair = ["native.bin", "--record", "native.json", "--require-replay"];
  invoke([...pair, "--expect-id", native.transactionId], 0);
  invoke([...pair, "--expect-id", mainnetId], 2);
  invoke(["legacy.bin", "--expect-id", legacy.transactionId, "--require-ml"], 1);
  // Even in wire-only mode an unsigned label cannot satisfy an external pin.
  put("other.json", { ...archived, signature: mainnetId });
  invoke(["other.json", "--wire-only", "--expect-id", mainnetId], 2);
  invoke(["other.json", "--expect-id", devnetId], 2);
});

test("CLI rejects missing, conflicting or repeated ID pins before disclosure or output", (t) => {
  const { cwd, invoke } = directory(t);
  const wrong = ["native.bin", "--expect-id", swap.transactionId];
  for (const args of [
    [...wrong, "--rpc", "--save-record", "saved.json"],
    [...wrong, "--simulate", "1"],
    ["native.bin", "--expect-id="],
    ["native.bin", "--expect-id", "sentinel", "--rpc"],
    [...wrong, "--expect-id", native.transactionId],
    ["--id", native.transactionId, "--expect-id", native.transactionId],
  ])
    invoke(args, 2);
  assert.throws(() => statSync(join(cwd, "saved.json")), { code: "ENOENT" });
  const verified = invoke(
    ["native.bin", "--expect-id", native.transactionId, "--rpc"],
    0,
    mock,
  );
  assert.equal(verified.execution.source, "edgenet");
});

test("CLI separates the actual payer, proposed signers and the full-size requirement", (t) => {
  const { invoke, put } = directory(t);
  const fixture = load("tests/interop/solana-kit/fixtures/mixed.json");
  const original = fixture.find((row) => row.name === "original");
  put("mixed.bin", Buffer.from(original.wireBase64, "base64"));
  const args = [
    "mixed.bin",
    "--require-ml-payer",
    "--signer-plan",
    "ML-DSA-44,Ed25519",
  ];
  const report = invoke([...args, "--min-free", "528"], 0);
  assert.equal(report.feePayerScheme, "ML-DSA-44");
  assert.equal(report.policy.requireMlDsa44Payer, true);
  assert.deepEqual(report.policy.signerPlan, ["ML-DSA-44", "Ed25519"]);
  assert.equal(report.signerPlan.projection.remainingBytes, 4197);
  assert.equal(report.projection.remainingBytes, 528);
  assert.deepEqual(invoke([...args, "--min-free", "529"], 1).issues, [
    "insufficient-room",
  ]);
  assert.deepEqual(invoke([...args, "--require-ml"], 1).issues, [
    "ed25519-present",
  ]);
  const actual = invoke(
    ["legacy.bin", "--require-ml-payer", "--signer-plan", "ML-DSA-44"],
    1,
  );
  assert.deepEqual(actual.issues, ["payer-not-ml"]);
  assert.equal(actual.feePayerScheme, "Ed25519");
  assert.equal(actual.signerPlan.feePayerScheme, "ML-DSA-44");
  const unchanged = invoke(["native.json"], 0);
  assert.equal(Object.hasOwn(unchanged, "signerPlan"), false);
  assert.deepEqual(unchanged.policy, {
    minFreeBytes: 0,
    requireMlDsa44: false,
  });
});

test("CLI rejects malformed signer plans without an RPC request or partial report", (t) => {
  const { invoke } = directory(t);
  for (const args of [
    ["native.bin", "--signer-plan", "Ed25519", "--rpc"],
    ["legacy.bin", "--signer-plan", "ML-DSA-44,Ed25519"],
    ["legacy.bin", "--signer-plan="],
    ["legacy.bin", "--signer-plan", "Ed25519", "--signer-plan", "Ed25519"],
    ["legacy.bin", "--require-ml-payer", "--require-ml-payer"],
    ["--id", native.transactionId, "--signer-plan", "ML-DSA-44, sentinel"],
    [
      "--id",
      native.transactionId,
      "--signer-plan",
      Array(13).fill("Ed25519").join(","),
    ],
  ])
    invoke(args, 2);
});

test("CLI matches a v1 swap snapshot with decimal strings without claiming replay", (t) => {
  const { invoke, put } = directory(t);
  const signed = load("tests/fixtures/vector/06-swap.json");
  const archive = fileURLToPath(
    fromRepo("examples/quantum-readiness/evidence/rpc/06-swap.json"),
  );
  put("v1.bin", bytes(signed));
  const report = invoke(["v1.bin", "--record", archive], 0);
  assert.equal(report.format, "v1");
  assert.equal(report.transactionId, signed.signature);
  assert.equal(report.signaturesVerified, true);
  assert.equal(report.signatureScope, "transaction-envelope");
  assert.equal(report.embeddedAuthorizationsChecked, false);
  const { execution } = report;
  assert.equal(execution.source, "snapshot");
  assert.equal(execution.rpcFinalized, false);
  assert.equal(execution.slot, 535_977_736);
  assert.equal(execution.feeLamports, 5_000);
  assert.equal(execution.computeUnitsConsumed, 233_797);
  assert.equal(execution.accountDeltas[0].deltaLamports, "-1513950");
  assert.equal(execution.verification, "reported-only");
  assert.equal(execution.balanceReplayVerified, false);
  const required = invoke([archive, "--require-replay"], 1);
  assert.deepEqual(required.execution, execution);
  assert.deepEqual(invoke([archive, "--require-ml"], 1).issues, [
    "ed25519-present",
  ]);
});

test("snapshot files reject ambiguous JSON and conflicting claims before reporting", (t) => {
  const { put, invoke } = directory(t);
  const text = JSON.stringify(native.record);
  for (const [from, to] of [
    ['"err":null', '"err":"sentinel","err":null'],
    ['"fee":', '"f\\u0065e":99,"fee":'],
    ['"Ok":null', '"Ok":1,"Ok":null'],
    ['"fee":5000', '"fee":5000.00000000000001'],
    ['"preBalances":[33160000', '"preBalances":[33160000.0000000001'],
    ["{", '{"signature":"sentinel",'],
    ["{", '{"result":null,'],
  ]) {
    const edited = text.replace(from, to);
    assert.notEqual(edited, text);
    put("sentinel.json", Buffer.from(edited));
    invoke(["sentinel.json", "--require-replay"], 2);
    invoke(["native.bin", "--record", "sentinel.json"], 2);
  }
});

test("wire-only ignores execution values but still requires an unambiguous transaction", (t) => {
  const { put, invoke } = directory(t);
  const record = {
    ...native.record,
    signature: "sentinel",
    meta: { fee: 0.25, err: "sentinel" },
  };
  put("input.json", record);
  const report = invoke(["input.json", "--wire-only"], 0);
  assert.equal(report.transactionId, native.transactionId);
  assert.equal(report.execution, undefined);
  for (const key of ["transaction", "transact\\u0069on"]) {
    const duplicate = '{"' + key + '":null,' + JSON.stringify(record).slice(1);
    put("input.json", Buffer.from(duplicate));
    invoke(["input.json", "--wire-only"], 2);
    invoke(["input.json"], 2);
  }
});

test("CLI exits 1 for a policy failure, missing balance check or failed execution", (t) => {
  const { invoke, put } = directory(t);
  assert.deepEqual(invoke(["legacy.bin", "--require-ml"], 1).issues, [
    "ed25519-present",
  ]);
  assert.deepEqual(invoke(["swap.json", "--min-free", "415"], 1).issues, [
    "insufficient-room",
  ]);
  invoke(["native.bin", "--require-replay"], 1);
  const unsupported = invoke(["setup.json", "--require-replay"], 1);
  assert.equal(unsupported.execution.verification, "reported-only");
  const failed = structuredClone(native.record);
  failed.meta.err = "AccountNotFound";
  failed.meta.status = { Err: failed.meta.err };
  failed.meta.postBalances = [...failed.meta.preBalances];
  failed.meta.postBalances[0] -= failed.meta.fee;
  put("failed.json", failed);
  assert.equal(invoke(["failed.json"], 1).execution.execution, "failed");
});

test("CLI exits 2 for malformed input, invalid combinations, mismatched bytes or forged balances", (t) => {
  const { invoke, put } = directory(t);
  const forged = structuredClone(native.record);
  forged.meta.postBalances[0] -= 1;
  put("invalid.json", forged);
  put("sentinel.json", Buffer.from("privateKey sentinel"));
  put("unsigned.bin", Buffer.alloc(8193));
  for (const args of [
    [],
    ["native.bin", "--record", "swap.json"],
    ["invalid.json"],
    ["sentinel.json"],
    ["unsigned.bin"],
    ["--id", "sentinel"],
    ["native.json", "--rpc"],
    ["native.bin", "--replay"],
    ["setup.json", "--replay"],
    ["native.bin", "--record", "native.json", "--rpc"],
    ["native.bin", "--simulate", "11"],
    ["native.bin", "--save-record", "sentinel.json"],
    ["native.bin", "--min-free", "8193"],
    ["native.bin", "--min-free", "0", "--min-free", "1"],
    ["native.bin", "--send-on-edgenet"],
  ])
    invoke(args, 2);
});

test("CLI pinned reads verify ID and wire, never overwrite snapshots, and count simulation failures", (t) => {
  const { cwd, invoke } = directory(t);
  const byId = invoke(
    ["--id", native.transactionId, "--save-record", "copy.json"],
    0,
    mock,
  );
  assert.equal(byId.transactionId, native.transactionId);
  assert.equal(byId.execution.rpcFinalized, true);
  const path = join(cwd, "copy.json");
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), native.record);
  if (process.platform !== "win32")
    assert.equal(statSync(path).mode & 0o777, 0o600);
  invoke(["native.bin", "--rpc", "--save-record", "copy.json"], 2, mock);
  assert.equal(
    invoke(["native.bin", "--rpc"], 0, mock).execution.source,
    "edgenet",
  );
  const sim = invoke(["native.bin", "--simulate", "1"], 1, mock);
  assert.equal(sim.simulation.failed, 1);
  assert.equal(sim.simulation.transactionSignaturesRedacted, true);
});
