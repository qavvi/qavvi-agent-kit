import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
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
  // Overloads share a single JavaScript export.
  assert.deepEqual(Object.keys(sdk).sort(), [...new Set(names)].sort());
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
const rpcFixture = (allowSimulation) => `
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
  } else if (${allowSimulation} && method==="simulateTransaction" && pinned) {
    const wire=Buffer.from(row.transaction[0],"base64");
    wire.fill(0,wire.length-2420);
    if(params[0]!==wire.toString("base64") || params[1].sigVerify!==false ||
      params[1].replaceRecentBlockhash!==true)process.exit(97);
    result={context:{slot:43},value:{err:"AccountNotFound",unitsConsumed:0}};
  } else process.exit(97);
  return Response.json({id,jsonrpc,result});
};`;
const mock = rpcFixture(true);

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
      return child.stderr;
    }
    assert.equal(child.stderr, "");
    if (args[0] === "--help") return child.stdout;
    const report = JSON.parse(child.stdout);
    assert.equal(report.ok, expected === 0);
    return report;
  };
  return { cwd, put, invoke };
}

const digest = (input) => createHash("sha256").update(input).digest("hex");
const wirePin = ["--transaction-sha256", digest(bytes(native.record))];
const recordHash = digest(JSON.stringify(native.record));

const vmLimit = "--max-vm-compute-units";
const localVm = ["native.json", "--transaction-sha256", recordHash, "--replay"];
const loadOptional = createRequire(import.meta.url);
let skipVm = false;
try {
  loadOptional.resolve("litesvm");
  loadOptional.resolve("@solana/kit");
} catch {
  skipVm = "Install litesvm@1.6.4 and @solana/kit@8.7.0 for CLI VM tests.";
}

test("CLI stops an over-budget success before simulation or saving the RPC result", (t) => {
  const { put, invoke, cwd } = directory(t);
  const record = structuredClone(native.record);
  record.meta.computeUnitsConsumed = 20_001;
  put("native.json", record);
  invoke(["native.json", "--simulate", "1"], 2);
  invoke(["native.bin", "--rpc", "--save-record", "saved.json", "--simulate", "1"],
    2, rpcFixture(false));
  assert.throws(() => statSync(join(cwd, "saved.json")), { code: "ENOENT" });
  assert.equal(invoke(["native.json", "--wire-only"], 0).execution, undefined);
});

test("CLI withholds a simulation that exceeds the original signed compute limit", (t) => {
  const { invoke } = directory(t);
  const impossible = mock.replace(
    'err:"AccountNotFound",unitsConsumed:0',
    'err:null,unitsConsumed:20001,replacementBlockhash:{blockhash:"test"}',
  );
  invoke(["native.bin", "--simulate", "1"], 2, impossible);
});

test("CLI VM ceiling requires a pinned local replay before any network request", (t) => {
  const { invoke, cwd, put } = directory(t);
  assert.match(invoke(["--help"], 0), /--max-vm-compute-units/);
  for (const args of [
    ["native.json", "--replay"],
    ["native.json", "--transaction-sha256", recordHash, "--require-replay"],
    [...localVm, "--wire-only"],
    [...localVm, vmLimit, "150"],
    ["native.bin", ...wirePin, "--replay"],
    ["native.bin", ...wirePin, "--replay", "--record", "native.json"],
    ["native.bin", ...wirePin, "--replay", "--rpc", "--save-record", "saved.json"],
    ["--id", native.transactionId, "--replay"],
  ]) invoke([...args, vmLimit, "150", "--simulate", "1"], 2);
  assert.throws(() => statSync(join(cwd, "saved.json")), { code: "ENOENT" });
  for (const bad of ["", "00", " 1", "1.0", "1e3", "-0", "+1", "9007199254740992"])
    assert.match(invoke([...localVm, vmLimit + "=" + bad], 2), /VM compute/);
  put("native.json", Buffer.from(JSON.stringify(native.record) + " "));
  const cap = [vmLimit, "150", "--simulate", "1"];
  assert.match(invoke([...localVm, ...cap], 2), /transaction file checksum/);
  const unsupported = [
    "swap.json", "--transaction-sha256", digest(JSON.stringify(swap.record)),
    "--replay", ...cap,
  ];
  assert.match(invoke(unsupported, 2), /local VM/);
});

test("CLI VM ceiling separates measured usage from reported units", { skip: skipVm }, (t) => {
  const { invoke, put } = directory(t);
  const original = invoke(localVm, 0);
  assert.equal("computeWithinLimit" in original.vm, false);
  assert.equal("maxVmComputeUnits" in original.policy, false);
  assert.equal("networkGate" in original, false);
  const match = invoke([
    "native.bin", ...wirePin, "--record", "native.json", "--record-sha256", recordHash,
    "--replay", vmLimit, "150", "--expect-fee-payer", native.sender,
    ...transferPins(native), "--max-fee-lamports", "5000",
  ], 0);
  assert.equal(match.execution.transferBudget.feeWithinLimit, true);
  assert.equal(match.vm.method, "translated-v2-to-legacy");
  assert.equal(match.vm.computeWithinLimit, true);
  assert.equal(match.policy.maxVmComputeUnits, 150);
  for (const hidden of [native.sender, native.recipient, recordHash, wirePin[1]])
    assert.equal(JSON.stringify(match).includes(hidden), false);
  for (const [reported, limit, pass] of [
    [1, 149, false], [0, 0, false], [151, 150, true], [undefined, 9007199254740991, true],
  ]) {
    const row = structuredClone(native.record);
    row.meta.computeUnitsConsumed = reported;
    put("edited.json", row);
    const report = invoke([
      "edited.json", "--transaction-sha256", digest(JSON.stringify(row)),
      "--replay", vmLimit, String(limit), ...(pass ? [] : ["--simulate", "1"]),
    ], pass ? 0 : 1);
    assert.equal(report.execution.computeUnitsConsumed, reported ?? null);
    assert.equal(report.vm.vmComputeUnitsConsumed, "150");
    assert.equal(report.vm.computeWithinLimit, pass);
    assert.deepEqual(report.issues, pass ? [] : ["vm-compute-limit-exceeded"]);
    assert.equal(report.networkGate.simulation, pass ? "not-requested" : "skipped");
  }
});

test("CLI VM ceiling gates simulation on all local checks", { skip: skipVm }, (t) => {
  const { invoke } = directory(t);
  const args = [...localVm, vmLimit, "150", "--simulate", "1"];
  const blocked = invoke([...args, "--min-free", "8192"], 1);
  assert.equal(blocked.vm.computeWithinLimit, true);
  assert.equal(blocked.networkGate.simulation, "skipped");
  assert.deepEqual(blocked.issues, ["insufficient-room"]);
  const skipped = invoke([
    ...args, "--min-free", "8192", ...transferPins(native), "--require-ml-sender",
  ], 1);
  assert.equal(skipped.vm, undefined);
  assert.equal(skipped.networkGate.simulation, "skipped");
  const allowed = invoke([...args, "--gate-network"], 1, mock);
  assert.equal(allowed.vm.computeWithinLimit, true);
  assert.equal(allowed.networkGate.simulation, "completed");
  assert.equal(allowed.simulation.failed, 1);
});

test("CLI VM ceiling rejects missing metering even with a matching RPC count", (t) => {
  const { invoke } = directory(t);
  const args = [...localVm, vmLimit, "150", "--simulate", "1"];
  if (skipVm) {
    assert.match(invoke(args, 2), /install litesvm/);
    return;
  }
  const override = (value) => offline + `
    import { createRequire } from "node:module";
    const { TransactionMetadata } = createRequire(${JSON.stringify(cli)})("litesvm");
    TransactionMetadata.prototype.computeUnitsConsumed = () => ${value};
  `;
  for (const value of ["undefined", "null", "-1n", "1n << 64n", "'150'"])
    assert.match(invoke(args, 2, override(value)), /local VM/);
  const zero = invoke([...localVm, vmLimit, "0"], 0, override("0n"));
  assert.equal(zero.vm.computeWithinLimit, true);
  assert.equal(zero.vm.vmComputeUnitsConsumed, "0");
});

test("CLI evidence pins cover the whole file even when signed bytes and balance deltas match", (t) => {
  const { invoke, put } = directory(t);
  const { feePayer } = sdk.inspectReadiness(bytes(native.record));
  const identity = [
    "--expect-id",
    native.transactionId,
    "--expect-fee-payer",
    feePayer,
  ];
  const json = ["native.json", ...identity];
  const pair = ["native.bin", "--record", "native.json", ...identity];
  const pinned = [...json, "--transaction-sha256", recordHash];
  const separate = [...pair, ...wirePin, "--record-sha256", recordHash];
  const report = invoke(
    [...pinned, "--require-evidence-pins", "--require-replay"],
    0,
  );
  assert.equal(report.policy.transactionPinned, true);
  assert.equal("recordPinned" in report.policy, false);
  const wireOnly = invoke([...pinned, "--wire-only"], 0);
  assert.equal(wireOnly.policy.transactionPinned, true);
  assert.equal(wireOnly.execution, undefined);
  const matched = invoke([...separate, "--require-replay"], 0);
  assert.deepEqual(matched.policy, { ...report.policy, recordPinned: true });
  assert.deepEqual(matched.execution, report.execution);
  for (const value of [feePayer, wirePin[1], recordHash])
    assert.equal(JSON.stringify(matched).includes(value), false);
  const adjusted = structuredClone(native.record);
  adjusted.meta.preBalances[0] += 100;
  adjusted.meta.postBalances[0] += 100;
  for (const change of [
    { ...native.record, slot: native.record.slot + 1 },
    adjusted,
    Buffer.from(JSON.stringify(native.record) + "\n"),
  ]) {
    put("native.json", change);
    const unpinned = invoke([...pair, "--require-replay"], 0);
    assert.equal("transactionPinned" in unpinned.policy, false);
    assert.equal("recordPinned" in unpinned.policy, false);
    assert.match(invoke(pinned, 2), /transaction file checksum/);
    invoke([...pinned, "--wire-only"], 2);
    assert.match(invoke(separate, 2), /separate record file checksum/);
  }
});

test("CLI evidence pins fail before remote reads, simulation or writing a new record", (t) => {
  const { invoke, cwd } = directory(t);
  const file = ["native.bin", ...wirePin];
  const pair = ["--record", "native.json"];
  const recordPin = ["--record-sha256", recordHash];
  for (const args of [
    ["native.bin", "--require-evidence-pins"],
    ["native.bin", "--transaction-sha256="],
    ["native.bin", "--record-sha256="],
    ["native.bin", "--transaction-sha256", wirePin[1].toUpperCase()],
    ["native.bin", "--transaction-sha256", "sentinel"],
    [...file, ...wirePin],
    [...file, ...pair],
    ["native.bin", ...pair, ...recordPin],
    [...file, ...recordPin],
    [...file, ...pair, "--record-sha256", wirePin[1], "--simulate", "1"],
    ["--id", native.transactionId, ...wirePin],
    ["legacy.bin", ...wirePin, "--simulate", "1"],
    ["legacy.bin", ...wirePin, "--rpc", "--save-record", "saved.json"],
  ])
    invoke(args, 2);
  assert.throws(() => statSync(join(cwd, "saved.json")), { code: "ENOENT" });
  const checked = invoke([...file, "--rpc"], 0, mock);
  assert.equal(checked.policy.transactionPinned, true);
  assert.equal("recordPinned" in checked.policy, false);
  assert.equal(checked.execution.source, "edgenet");
});

test("CLI evidence pins preserve signature, record correspondence and policy checks", (t) => {
  const { invoke, put, cwd } = directory(t);
  const damaged = bytes(native.record);
  damaged[damaged.length - 1] ^= 1;
  put("damaged.bin", damaged);
  invoke(["damaged.bin", "--transaction-sha256", digest(damaged)], 2);
  const legacyFile = [
    "legacy.bin",
    "--transaction-sha256",
    digest(bytes(legacy.record)),
  ];
  invoke(
    [...legacyFile, "--record", "native.json", "--record-sha256", recordHash],
    2,
  );
  const failed = invoke([...legacyFile, "--require-ml"], 1);
  assert.equal(failed.policy.transactionPinned, true);
  assert.deepEqual(failed.issues, ["ed25519-present"]);
  symlinkSync("native.bin", join(cwd, "link.bin"));
  invoke(["link.bin", ...wirePin], 2);
  linkSync(join(cwd, "native.bin"), join(cwd, "copy.bin"));
  invoke(["native.bin", ...wirePin], 2);
});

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

test("fee payer pins match the verified first signer across all four formats", () => {
  for (const record of [
    legacy.record,
    load("examples/solana/public-payment/transaction.json"),
    load("examples/quantum-readiness/evidence/rpc/06-swap.json"),
    native.record,
    swap.record,
  ]) {
    const wire = bytes(record);
    const original = sdk.inspectReadiness(wire);
    const expectedFeePayer = original.signers[0].address;
    const pins = {
      expectedFeePayer,
      expectedTransactionId: original.transactionId,
    };
    const result = sdk.assessReadiness(wire, pins);
    assert.equal(result.policy.expectedFeePayer, expectedFeePayer);
    assert.deepEqual(result.inspection, original);
    assert.throws(() =>
      sdk.assessReadiness(wire, { ...pins, expectedTransactionId: "wrong" }),
    );
    // In the two-signer swap the other key really signed with ML-DSA-44.
    assert.throws(
      () =>
        sdk.assessReadiness(wire, {
          ...pins,
          expectedFeePayer: original.accountKeys[1],
        }),
      /expected fee payer/i,
    );
  }
  const wire = bytes(native.record);
  const expectedFeePayer = sdk.inspectReadiness(wire).feePayer;
  wire[wire.length - 1] ^= 1;
  assert.throws(() => sdk.assessReadiness(wire, { expectedFeePayer }));
});

test("a sponsor can sign new transactions while a different ML payer fails", () => {
  const policy = { expectedFeePayer: native.sender, requireMlDsa44Payer: true };
  const next = run.attempts[2];
  assert.notEqual(native.transactionId, next.transactionId);
  for (const row of [native, next])
    assert.ok(sdk.assessReadiness(bytes(row.record), policy).passesPolicy);
  const other = load("examples/solana/edgenet-ml-dsa-transfer.json");
  const wire = bytes(other.record);
  assert.ok(
    sdk.assessReadiness(wire, { requireMlDsa44Payer: true }).passesPolicy,
  );
  assert.throws(() => sdk.assessReadiness(wire, policy), /expected fee payer/i);
});

test("fee payer pins reject unset values, accessors and edits during policy reads", () => {
  const wire = bytes(swap.record);
  const { feePayer, signers } = sdk.inspectReadiness(wire);
  for (const expectedFeePayer of [
    undefined,
    null,
    "",
    feePayer + " ",
    feePayer.toLowerCase(),
    [feePayer],
    "1".repeat(32),
    "0".repeat(44),
  ])
    assert.throws(() => sdk.assessReadiness(wire, { expectedFeePayer }));
  let reads = 0;
  for (const policy of [
    Object.create({ expectedFeePayer: feePayer }),
    {
      get expectedFeePayer() {
        reads++;
        return feePayer;
      },
    },
    {
      expectedFeePayer: signers[1].address,
      get signerPlan() {
        this.expectedFeePayer = feePayer;
        return undefined;
      },
    },
  ])
    assert.throws(() => sdk.assessReadiness(wire, policy));
  assert.equal(reads, 0);
});

test("CLI checks a sponsor independently of the scheme, record labels and replay", (t) => {
  const { invoke, put } = directory(t);
  assert.match(invoke(["--help"], 0), /--expect-fee-payer/);
  const { feePayer, signers, accountKeys } = sdk.inspectReadiness(
    bytes(swap.record),
  );
  const pin = ["--expect-fee-payer", feePayer];
  const args = ["swap.json", "--require-ml-payer", "--require-replay"];
  const prior = invoke(args, 0);
  assert.equal(prior.policy.feePayerMatched, undefined);
  assert.equal(prior.execution.transfers[0].sender, feePayer);
  const checked = invoke([...args, ...pin], 0);
  assert.equal(checked.policy.feePayerMatched, true);
  assert.equal(checked.execution.rpcFinalized, false);
  assert.equal(checked.execution.transfers[0].sender, "account[0]");
  assert.equal(checked.execution.transfers[0].recipient, "account[1]");
  for (const key of accountKeys)
    assert.equal(JSON.stringify(checked).includes(key), false);
  invoke([...args, "--expect-fee-payer", signers[1].address], 2);
  put("edited.json", { ...swap.record, feePayer: signers[1].address });
  invoke(
    ["edited.json", "--wire-only", "--expect-fee-payer", signers[1].address],
    2,
  );
  const payer = sdk.inspectReadiness(bytes(legacy.record)).feePayer;
  const ed = invoke(
    ["legacy.bin", "--require-ml-payer", "--expect-fee-payer", payer],
    1,
  );
  assert.deepEqual(ed.issues, ["payer-not-ml"]);
});

test("CLI rejects invalid payer pins before optional network reads, simulation or writes", (t) => {
  const { cwd, invoke } = directory(t);
  const { feePayer, accountKeys } = sdk.inspectReadiness(bytes(native.record));
  const wrong = ["native.bin", "--expect-fee-payer", accountKeys[1]];
  for (const args of [
    [...wrong, "--rpc", "--save-record", "saved.json"],
    [...wrong, "--simulate", "1"],
    [...wrong, "--expect-id", native.transactionId],
    ["native.bin", "--expect-fee-payer="],
    ["native.bin", "--expect-fee-payer", "sentinel", "--rpc"],
    [...wrong, "--expect-fee-payer", feePayer],
    ["--id", native.transactionId, "--expect-fee-payer", feePayer],
  ])
    invoke(args, 2);
  assert.throws(() => statSync(join(cwd, "saved.json")), { code: "ENOENT" });
  const checked = invoke(
    [
      "native.bin",
      "--expect-id",
      native.transactionId,
      "--expect-fee-payer",
      feePayer,
      "--rpc",
    ],
    0,
    mock,
  );
  assert.equal(checked.execution.source, "edgenet");
  assert.equal(checked.policy.expectedTransactionId, native.transactionId);
  assert.equal(JSON.stringify(checked).includes(feePayer), false);
});

const transferPins = ({ sender, recipient, lamports }) => [
  "--expect-sender",
  sender,
  "--expect-recipient",
  recipient,
  "--expect-lamports",
  String(lamports),
];

test("CLI sender policy requires a complete local order before any lookup or save", (t) => {
  const { invoke, cwd } = directory(t);
  const pins = transferPins(native);
  const requireSender = "--require-ml-sender";
  assert.match(invoke(["--help"], 0), /--require-ml-sender/);
  for (const args of [
    ["--id", native.transactionId],
    ["--id", native.transactionId, ...pins],
    ["native.bin", "--require-ml", "--rpc", "--save-record", "copy.json"],
    ["native.json", ...pins, requireSender],
    ...[0, 2, 4].map((i) => ["native.bin", ...pins.toSpliced(i, 2), "--rpc"]),
    ["native.bin", ...transferPins(legacy), "--rpc", "--simulate", "1"],
  ]) {
    const error = invoke([...args, requireSender], 2);
    for (const address of [native.sender, native.recipient, legacy.sender])
      assert.equal(error.includes(address), false);
  }
  assert.throws(() => statSync(join(cwd, "copy.json")), { code: "ENOENT" });
  const strict = ["native.bin", ...pins, requireSender];
  const local = invoke(strict, 0);
  assert.equal(local.solSenderScheme, "ML-DSA-44");
  assert.equal(local.policy.requireMlDsa44Sender, true);
  assert.equal(local.execution, undefined);
  const rpc = invoke([...strict, "--rpc", "--require-replay"], 0, mock);
  assert.equal(rpc.execution.balanceReplayVerified, true);
  assert.equal(rpc.execution.transfers[0].sender, "account[0]");
  const over = invoke([...strict, "--min-free", "4295", "--rpc"], 1);
  assert.deepEqual(over.issues, ["insufficient-room"]);
  assert.equal(over.execution, undefined);
});

test("CLI sender policy uses the signed source even with a migrated sponsor and plan", (t) => {
  const { invoke, put, cwd } = directory(t);
  const { wireBase64, payer } = load("tests/interop/solana-kit/fixtures/mixed.json")[0];
  put("mixed.bin", Buffer.from(wireBase64, "base64"));
  const terms = {
    sender: "Bow1CGKGDB9mNxeWdw85E2aCthQ1oZX4oFEe7fYT17ew",
    recipient: "79cu2QNvp92chEmBhBgcUfERDT9KHnUcr8eiJb5WzKML",
    lamports: "1",
  };
  const pins = [
    "mixed.bin", ...transferPins(terms), "--expect-fee-payer", payer,
    "--require-ml-payer", "--signer-plan", "ML-DSA-44,ML-DSA-44",
  ];
  const payerOnly = invoke(pins, 0);
  assert.equal(payerOnly.feePayerScheme, "ML-DSA-44");
  assert.equal(payerOnly.solSenderScheme, "Ed25519");
  assert.equal(payerOnly.signerPlan.mlDsa44, 2);
  assert.equal(Object.hasOwn(payerOnly.policy, "requireMlDsa44Sender"), false);
  const strict = [...pins, "--require-ml-sender"];
  const failed = invoke(strict, 1);
  assert.deepEqual(failed, {
    ...payerOnly, ok: false, issues: ["sender-not-ml"],
    policy: { ...payerOnly.policy, requireMlDsa44Sender: true },
  });
  for (const value of [payer, terms.sender, terms.recipient])
    assert.equal(JSON.stringify(failed).includes(value), false);
  const remote = [
    ...strict, "--rpc", "--max-fee-lamports", "10000", "--save-record",
    "blocked.json", "--replay", "--simulate", "1",
  ];
  assert.match(
    invoke([...strict, "--rpc", "--max-fee-lamports", "10000.0"], 2),
    /fee ceiling/,
  );
  assert.deepEqual(invoke(remote, 1), failed);
  assert.deepEqual(invoke([...remote, "--require-ml"], 1), {
    ...failed, issues: ["ed25519-present"],
    policy: { ...failed.policy, requireMlDsa44: true },
  });
  assert.throws(() => statSync(join(cwd, "blocked.json")), { code: "ENOENT" });
});

test("CLI sender policy still checks local balance evidence and the reported fee", (t) => {
  const { invoke, put } = directory(t);
  put("legacy.json", legacy.record);
  const args = [
    "legacy.bin", "--record", "legacy.json", ...transferPins(legacy),
    "--expect-fee-payer", legacy.sender, "--require-ml-payer", "--require-ml-sender",
    "--require-replay", "--simulate", "1", "--max-fee-lamports",
  ];
  const result = invoke([...args, "5000"], 1);
  assert.deepEqual(result.issues, ["payer-not-ml", "sender-not-ml"]);
  assert.equal(result.solSenderScheme, "Ed25519");
  assert.equal(result.execution.balanceReplayVerified, true);
  assert.equal(result.execution.transferBudget.feeWithinLimit, true);
  assert.equal(result.simulation, undefined);
  for (const address of [legacy.sender, legacy.recipient])
    assert.equal(JSON.stringify(result).includes(address), false);
  assert.match(invoke([...args, "4999"], 2), /fee ceiling/);
});

test("CLI fee ceilings require independent pins and successful balance replay", (t) => {
  const { invoke, cwd } = directory(t);
  const terms = transferPins(native);
  const payer = ["--expect-fee-payer", native.sender];
  const pins = [...payer, ...terms];
  const cap = ["--max-fee-lamports", "5000"];
  assert.match(invoke(["--help"], 0), /--max-fee-lamports/);
  const local = invoke(["native.json", ...pins, ...cap], 0);
  assert.equal(local.execution.transferBudget.feeWithinLimit, true);
  assert.equal(local.execution.transferBudget.feePayerDebitLamports, "1005000");
  assert.equal(local.execution.rpcFinalized, false);
  assert.equal(local.execution.transfers[0].sender, "account[0]");
  for (const address of [native.sender, native.recipient])
    assert.equal(JSON.stringify(local).includes(address), false);
  const pair = invoke([
    "native.bin", "--record", "native.json", ...pins, ...cap,
    ...wirePin, "--record-sha256", recordHash, "--require-replay",
  ], 0);
  assert.deepEqual(pair.execution, local.execution);
  const policyFailure = invoke(["native.json", ...pins, ...cap, "--min-free", "8192"], 1);
  assert.equal(policyFailure.execution.transferBudget.feeWithinLimit, true);
  assert.deepEqual(policyFailure.issues, ["insufficient-room"]);

  const rpc = ["native.bin", "--rpc", "--save-record", "saved.json"];
  for (const args of [
    [...rpc, ...terms, ...cap], [...rpc, ...payer, ...cap],
    [...rpc, ...pins, "--max-fee-lamports="],
    [...rpc, ...pins, "--max-fee-lamports", "5000.0"],
    [...rpc, ...pins, ...cap, ...cap],
    ["--id", native.transactionId, ...cap],
    ["native.bin", ...pins, ...cap, "--simulate", "1"],
    ["native.json", "--wire-only", ...pins, ...cap],
    ["native.json", ...pins, "--max-fee-lamports", "4999", "--replay", "--simulate", "1"],
  ]) invoke(args, 2);
  const readOnly = mock.replace('method==="simulateTransaction"', "false");
  const failure = invoke([
    ...rpc, ...pins, "--max-fee-lamports", "4999", "--simulate", "1",
  ], 2, readOnly);
  assert.match(failure, /fee ceiling/);
  for (const value of [native.sender, native.recipient, "4999"])
    assert.equal(failure.includes(value), false);
  assert.throws(() => statSync(join(cwd, "saved.json")), { code: "ENOENT" });
  const remote = invoke([...rpc, ...pins, ...cap], 0, readOnly);
  assert.deepEqual(remote.execution.transferBudget, local.execution.transferBudget);
  assert.equal(remote.execution.source, "edgenet");
});

test("CLI checks SOL terms from the signed bytes independently of execution", (t) => {
  const { invoke, put } = directory(t);
  const help = invoke(["--help"], 0);
  for (const flag of [
    "--expect-sender",
    "--expect-recipient",
    "--expect-lamports",
  ])
    assert.ok(help.includes(flag));
  const pins = transferPins(native);
  const local = invoke(["native.bin", ...pins], 0);
  assert.deepEqual(local.policy, {
    minFreeBytes: 0,
    requireMlDsa44: false,
    solTransferMatched: true,
  });
  assert.equal(local.execution, undefined);
  for (const value of [
    native.sender,
    native.recipient,
    String(native.lamports),
  ])
    assert.equal(JSON.stringify(local).includes(value), false);
  invoke(["native.bin", ...pins, "--require-replay"], 1);
  const ed = invoke(["legacy.bin", ...transferPins(legacy), "--require-ml"], 1);
  assert.equal(ed.policy.solTransferMatched, true);
  assert.deepEqual(ed.issues, ["ed25519-present"]);

  put("edited.json", {
    transaction: native.record.transaction,
    sender: legacy.sender,
    solTransferMatched: true,
  });
  const wireOnly = ["edited.json", "--wire-only"];
  assert.deepEqual(invoke([...wireOnly, ...pins], 0), local);
  invoke([...wireOnly, ...transferPins(legacy)], 2);
});

test("CLI redacts SOL pins and keeps balance replay and other pins independent", (t) => {
  const { invoke, put } = directory(t);
  const pins = transferPins(native);
  const checked = invoke(["native.json", ...pins, "--require-replay"], 0);
  assert.equal(checked.policy.solTransferMatched, true);
  assert.equal(checked.policy.feePayerMatched, undefined);
  assert.equal(checked.execution.balanceReplayVerified, true);
  assert.equal(checked.execution.rpcFinalized, false);
  assert.equal(checked.execution.transfers[0].sender, "account[0]");
  assert.equal(checked.execution.transfers[0].recipient, "account[1]");
  for (const key of sdk.inspectReadiness(bytes(native.record)).accountKeys)
    assert.equal(JSON.stringify(checked).includes(key), false);

  const pair = [
    "native.bin",
    "--record",
    "native.json",
    ...pins,
    ...wirePin,
    "--record-sha256",
    recordHash,
    "--expect-id",
    native.transactionId,
    "--expect-fee-payer",
    native.sender,
  ];
  const combined = invoke([...pair, "--require-replay"], 0);
  assert.deepEqual(combined.policy, {
    ...checked.policy,
    expectedTransactionId: native.transactionId,
    feePayerMatched: true,
    transactionPinned: true,
    recordPinned: true,
  });
  assert.deepEqual(combined.execution, checked.execution);
  invoke([...pair.slice(0, -1), native.recipient], 2);
  const forged = structuredClone(native.record);
  forged.meta.postBalances[1]++;
  put("forged.json", forged);
  invoke(["forged.json", ...pins], 2);
});

test("CLI rejects partial or mismatched SOL pins before RPC, simulation or writes", (t) => {
  const { invoke, cwd } = directory(t);
  const pins = transferPins(native);
  const save = ["--rpc", "--save-record", "saved.json"];
  for (const i of [0, 2, 4]) {
    invoke(["native.bin", ...pins.toSpliced(i, 2), ...save], 2);
    invoke(["native.bin", ...pins, pins[i], pins[i + 1]], 2);
  }
  invoke(["--id", native.transactionId, ...pins], 2);
  invoke(["native.bin", "--expect-lamports=", ...save], 2);
  assert.match(
    invoke(["native.json", ...transferPins(legacy), "--replay"], 2),
    /expected SOL transfer/,
  );
  for (const change of [
    { sender: legacy.sender },
    { recipient: legacy.sender },
    { lamports: native.lamports + 1 },
    { lamports: "01000000" },
    { lamports: "1e6" },
    { recipient: "sentinel" },
  ]) {
    const terms = { ...native, ...change };
    const wrong = ["native.bin", ...transferPins(terms)];
    const error = invoke([...wrong, ...save], 2);
    for (const value of [terms.sender, terms.recipient, terms.lamports])
      assert.equal(error.includes(value), false);
    invoke([...wrong, "--simulate", "1"], 2);
  }
  assert.throws(() => statSync(join(cwd, "saved.json")), { code: "ENOENT" });
  const result = invoke(
    ["native.bin", ...pins, ...save, "--simulate", "1"],
    1,
    mock,
  );
  assert.equal(result.policy.solTransferMatched, true);
  assert.equal(result.execution.source, "edgenet");
  assert.equal(result.execution.transfers[0].recipient, "account[1]");
  assert.equal(result.simulation.failed, 1);
  assert.deepEqual(
    JSON.parse(readFileSync(join(cwd, "saved.json"), "utf8")),
    native.record,
  );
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
  assert.equal(Object.hasOwn(unchanged, "solSenderScheme"), false);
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
  put("position.json", { ...native.record, transactionIndex: "0" });
  invoke(["position.json"], 2);
  assert.equal(invoke(["position.json", "--wire-only"], 0).execution, undefined);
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

function failedTransfer() {
  const failed = structuredClone(native.record);
  failed.meta.err = "AccountNotFound";
  failed.meta.status = { Err: failed.meta.err };
  failed.meta.postBalances = [...failed.meta.preBalances];
  failed.meta.postBalances[0] -= failed.meta.fee;
  return failed;
}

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
  put("failed.json", failedTransfer());
  assert.equal(invoke(["failed.json"], 1).execution.execution, "failed");
  const pinned = invoke(["failed.json", ...transferPins(native)], 1);
  assert.equal(pinned.policy.solTransferMatched, true);
  assert.equal(pinned.execution.execution, "failed");
  assert.equal(pinned.execution.balanceReplayVerified, false);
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

test("CLI network gate stops disclosure on a local signer or size failure", (t) => {
  const { cwd, invoke } = directory(t);
  const remote = [
    "--gate-network", "--rpc", "--save-record", "blocked.json",
    "--replay", "--simulate", "1",
  ];
  for (const args of [
    ["legacy.bin", "--require-ml"],
    ["legacy.bin", "--require-ml-payer", "--signer-plan", "ML-DSA-44"],
    ["native.bin", "--min-free", "4295"],
    ["legacy.bin", ...transferPins(legacy), "--require-ml-sender"],
  ]) {
    const local = invoke(args, 1);
    assert.equal("networkGate" in local, false);
    assert.deepEqual(invoke([...args, ...remote], 1), {
      ...local,
      networkGate: { rpc: "skipped", simulation: "skipped" },
    });
  }
  assert.throws(() => statSync(join(cwd, "blocked.json")), { code: "ENOENT" });
  // Existing callers can still request diagnostics despite a size failure.
  const diagnostic = invoke(
    ["native.bin", "--min-free", "4295", "--rpc", "--simulate", "1"],
    1,
    mock,
  );
  assert.equal(diagnostic.execution.rpcFinalized, true);
  assert.equal(diagnostic.simulation.failed, 1);
  assert.equal("networkGate" in diagnostic, false);
});

test("CLI network gate requires a local file and still rejects invalid evidence", (t) => {
  const { invoke } = directory(t);
  const gate = "--gate-network";
  assert.match(invoke(["--help"], 0), /--gate-network/);
  assert.deepEqual(invoke(["native.bin", gate], 0).networkGate, {
    rpc: "not-requested", simulation: "not-requested",
  });
  for (const args of [
    ["--id", native.transactionId],
    ["native.bin", gate, "--rpc"],
    ["legacy.bin", "--require-ml", "--record", "native.json", "--simulate", "1"],
    ["legacy.bin", "--require-ml", ...wirePin, "--rpc"],
    [
      "legacy.bin", "--require-ml", ...transferPins(legacy),
      "--expect-fee-payer", legacy.sender, "--max-fee-lamports", "01", "--rpc",
    ],
  ])
    invoke([...args, gate], 2);
});

test("CLI network gate retains local checks and withholds simulation until replay passes", (t) => {
  const { invoke } = directory(t);
  const flags = ["--gate-network", "--simulate", "1"];
  const skipped = { rpc: "not-requested", simulation: "skipped" };
  const over = invoke(["native.json", "--min-free", "4295", ...flags], 1);
  assert.equal(over.execution.balanceReplayVerified, true);
  assert.deepEqual(over.networkGate, skipped);
  for (const file of ["native.bin", "setup.json"]) {
    const missing = invoke([file, "--require-replay", ...flags], 1);
    assert.deepEqual(missing.networkGate, skipped);
    assert.equal(missing.simulation, undefined);
  }
  const allowed = invoke(["native.json", "--require-replay", ...flags], 1, mock);
  assert.equal(allowed.simulation.failed, 1);
  assert.deepEqual(allowed.networkGate, {
    rpc: "not-requested", simulation: "completed",
  });
});

test("CLI network gate separates an allowed lookup from a later simulation", (t) => {
  const { invoke, put } = directory(t);
  const args = ["native.bin", "--gate-network", "--rpc"];
  const lookup = invoke([...args, "--require-replay"], 0, mock);
  assert.deepEqual(lookup.networkGate, {
    rpc: "completed", simulation: "not-requested",
  });
  const both = invoke([...args, "--require-replay", "--simulate", "1"], 1, mock);
  assert.deepEqual(both.networkGate, { rpc: "completed", simulation: "completed" });
  assert.equal(both.simulation.failed, 1);
  put("native.json", failedTransfer());
  const result = invoke([...args, "--simulate", "1"], 1, rpcFixture(false));
  assert.equal(result.execution.execution, "failed");
  assert.equal(result.simulation, undefined);
  assert.deepEqual(result.networkGate, { rpc: "completed", simulation: "skipped" });
  const local = invoke(["native.json", "--gate-network", "--simulate", "1"], 1);
  assert.equal(local.execution.execution, "failed");
  assert.equal(local.networkGate.simulation, "skipped");
});
