import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { inspectVectorCompute as compute } from "qavvi-agent-kit/solana/vector";
import { inspectVectorSwapSettlement } from "qavvi-agent-kit/solana/vector-settlement";

const load = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url)));
const archive = load("../examples/quantum-readiness/evidence/rpc/06-swap.json");
const signed = load("./fixtures/vector/06-swap.json");
const expected = {
  wire: new Uint8Array(Buffer.from(signed.transaction[0], "base64")),
  priorState: load("./fixtures/vector/06-swap-prior.json"),
  policy: load("./fixtures/vector/06-swap-policy.json"),
  outputDecimals: 6,
  maxFeeLamports: "5000",
  maxPayerDebitLamports: "1513950",
};
const settle = (record) => inspectVectorSwapSettlement(record, expected);

// Simulate a default on just the affected object or array. A read would
// silently restore the exact value that is missing from this record.
function inherited(path, check) {
  const record = structuredClone(archive);
  const keys = path.split(".");
  const field = keys.pop();
  const target = keys.reduce((obj, key) => obj[key], record);
  assert(Object.hasOwn(target, field));
  const value = target[field];
  delete target[field];
  let reads = 0;
  const proto = Object.create(Object.getPrototypeOf(target));
  Object.defineProperty(proto, field, {
    get() {
      reads++;
      return value;
    },
  });
  Object.setPrototypeOf(target, proto);
  check(record);
  assert.equal(reads, 0, path);
}

function requiresOwn(inspect, paths) {
  for (const path of paths)
    inherited(path, (record) => assert.throws(() => inspect(record), path));
}

test("Vector compute and swap reports require the archive's own execution fields", () => {
  for (const inspect of [compute, settle]) {
    const result = inspect(archive);
    assert.equal(result.transactionId, signed.signature);
    assert.equal(result.executionVerified, false);
    assert.equal(result.finalityVerified, false);
    requiresOwn(inspect, [
      "transaction",
      "transaction.0",
      "transaction.1",
      "version",
      "slot",
      "meta",
      "meta.err",
      "meta.loadedAddresses.writable",
      "meta.loadedAddresses.readonly",
    ]);
    for (const key of ["status", "loadedAddresses"])
      inherited("meta." + key, (record) => assert.deepEqual(inspect(record), result));
  }
});

test("compute needs explicit runtime logs, CU and a consistent status", () => {
  requiresOwn(compute, [
    "meta.logMessages",
    "meta.logMessages.1",
    "meta.computeUnitsConsumed",
  ]);
  inherited("meta.status.Ok", (record) => {
    record.meta.status.Err = "InstructionError";
    assert.throws(() => compute(record));
  });
  const record = structuredClone(archive);
  record.meta.status = { Err: "InstructionError" };
  Object.defineProperty(record.meta.status, "Ok", { value: null });
  assert.throws(() => compute(record));
});

test("a swap must supply every balance, token detail and inner call it matches", () => {
  requiresOwn(settle, [
    "meta.fee",
    "meta.preBalances.2",
    "meta.postBalances.1",
    "meta.preTokenBalances.0",
    "meta.postTokenBalances.0.accountIndex",
    "meta.postTokenBalances.0.owner",
    "meta.postTokenBalances.0.mint",
    "meta.postTokenBalances.0.programId",
    "meta.postTokenBalances.0.uiTokenAmount",
    "meta.postTokenBalances.0.uiTokenAmount.amount",
    "meta.postTokenBalances.0.uiTokenAmount.decimals",
    "meta.innerInstructions.0",
    "meta.innerInstructions.0.index",
    "meta.innerInstructions.0.instructions",
    "meta.innerInstructions.0.instructions.0",
    "meta.innerInstructions.0.instructions.0.programIdIndex",
    "meta.innerInstructions.0.instructions.0.stackHeight",
    "meta.innerInstructions.0.instructions.0.accounts",
    "meta.innerInstructions.0.instructions.0.accounts.0",
    "meta.innerInstructions.0.instructions.0.data",
  ]);
  for (const key of ["computeUnitsConsumed", "rewards"])
    inherited("meta." + key, (record) => assert.deepEqual(settle(record), settle(archive)));
  assert.throws(() => settle(null), { code: "QAVVI_NOT_FINALIZED" });
});

test("custom iterators cannot replace explicit but invalid array entries", () => {
  for (const [inspect, select] of [
    [compute, (m) => m.logMessages],
    [settle, (m) => m.postTokenBalances],
    [settle, (m) => m.innerInstructions[0].instructions],
  ]) {
    const record = structuredClone(archive);
    const entries = select(record.meta);
    const original = entries.slice();
    entries[0] = null;
    entries[Symbol.iterator] = original.values.bind(original);
    assert.throws(() => inspect(record));
  }
});
