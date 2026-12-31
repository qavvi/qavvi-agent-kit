import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { auditQuantumTransaction as audit } from "../src/capsules/pq-audit.js";

const json = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const payment = json("../examples/solana/edgenet-ml-dsa-transfer.json");
const native = payment.record;
const swap = json("../examples/solana/edgenet-ml-dsa-swap.json").record;
const vector = (name) =>
  json("../examples/quantum-readiness/evidence/rpc/" + name + ".json");
const bench = json(
  "../examples/quantum-readiness/benchmarks/first-vector-536145689.json",
).raw;
const priorState = json("./fixtures/vector/06-swap-prior.json");
const swapPolicy = json("./fixtures/vector/06-swap-policy.json");
const wire = (r) => Buffer.from(r.transaction[0], "base64");

beforeEach((t) =>
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  ),
);

test("Edgenet v2 separates native signatures, program CU and RPC execution", () => {
  const a = audit(native, { expectedWire: wire(native) });
  assert.equal(a.kind, "native");
  assert.equal(a.transactionId, payment.transactionId);
  assert.equal(a.slot, 555506);
  assert.equal(a.wireBytes, wire(native).length);
  assert.deepEqual([a.units, a.limit, a.remaining], [150, 20000, 19850]);
  assert.deepEqual([a.stages, a.verificationUnits], [null, null]);
  assert.deepEqual(a.schemes, ["ML-DSA-44"]);
  assert.equal(a.feePayerScheme, "ML-DSA-44");
  assert.equal(a.feeLamports, "5000");
  for (const b of [
    a.authorizationVerified,
    a.signaturesChecked,
    a.instructionsBound,
    a.envelopeVerified,
    a.wireMatched,
    a.balanceReplayVerified,
  ])
    assert.equal(b, true);
  assert.equal(a.executionSource, "rpc");
  assert.equal(a.executionVerified, false);
  assert.equal(a.finalityVerified, false);
  const b = audit(swap);
  assert.deepEqual(b.schemes, ["ML-DSA-44", "ML-DSA-44"]);
  assert.deepEqual([b.units, b.limit, b.feeLamports], [255, 200000, "10000"]);
  assert.notEqual(b.workload, a.workload);
  assert.equal(b.wireMatched, false);
});

test("All 32 archived native transfers have distinct IDs and one workload", () => {
  const batch = json("../benchmarks/edgenet-001.json")
    .attempts.filter(({ record }) => record.version === 2)
    .map(({ record }) => audit(record));
  assert.equal(batch.length, 32);
  assert.equal(new Set(batch.map((a) => a.transactionId)).size, 32);
  const expected = audit(native).workload;
  assert.ok(batch.every((a) => a.workload === expected && a.units === 150));
});

test("the audit still reads decimal v2 archives and requires compute usage for both versions", () => {
  const record = structuredClone(native);
  record.slot = String(record.slot);
  record.transactionIndex = "0";
  const { meta } = record;
  meta.fee = String(meta.fee);
  meta.computeUnitsConsumed = String(meta.computeUnitsConsumed);
  meta.preBalances = meta.preBalances.map(String);
  meta.postBalances = meta.postBalances.map(String);
  const original = structuredClone(record);
  assert.deepEqual(audit(record), audit(native));
  assert.deepEqual(record, original);
  assert.throws(() => audit({ ...record, transactionIndex: "00" }));
  for (const archive of [record, vector("02-transfer")]) {
    delete archive.meta.computeUnitsConsumed;
    assert.throws(() => audit(archive));
  }
});

test("Vector transfer compares identical layouts across distinct signed transactions", () => {
  const first = vector("02-transfer");
  const a = audit(first);
  const before = JSON.stringify(bench);
  const b = audit(bench);
  assert.equal(JSON.stringify(bench), before);
  assert.equal(a.kind, "vector");
  assert.equal(a.feePayerScheme, "Ed25519");
  assert.deepEqual(a.schemes, ["Falcon-512"]);
  assert.equal(a.envelopeVerified, true);
  for (const flag of [
    a.authorizationVerified,
    a.signaturesChecked,
    a.instructionsBound,
    a.balanceReplayVerified,
    a.executionVerified,
    a.finalityVerified,
  ])
    assert.equal(flag, false);
  assert.deepEqual(
    a.stages.map((s) => s.units),
    [163298, 1171, 3481],
  );
  assert.deepEqual([a.verificationUnits, a.units], [163298, 167950]);
  assert.deepEqual([b.verificationUnits, b.units], [162407, 167059]);
  assert.notEqual(a.transactionId, b.transactionId);
  assert.equal(a.workload, b.workload);
  assert.match(a.workload, /^[a-f0-9]{64}$/);
  const mixed = audit(vector("08-proof"));
  assert.notEqual(a.workload, mixed.workload);
  assert.deepEqual(mixed.schemes, ["Falcon-512", "ML-DSA-44"]);
  assert.deepEqual([mixed.verificationUnits, mixed.units], [432136, 457856]);
});

test("Vector authorization requires independent prior state and checks supplied policy", () => {
  const record = vector("06-swap");
  const expectedWire = wire(json("./fixtures/vector/06-swap.json"));
  const a = audit(record, { priorState });
  assert.equal(a.authorizationVerified, true);
  assert.equal(a.swapPolicyMatched, false);
  const b = audit(record, { priorState, swapPolicy, expectedWire });
  for (const flag of [
    b.signaturesChecked,
    b.instructionsBound,
    b.authorizationVerified,
    b.swapPolicyMatched,
    b.wireMatched,
  ])
    assert.equal(flag, true);
  assert.equal(b.workload, a.workload);
  assert.equal(b.workload, audit(record).workload);
  assert.equal(b.executionVerified, false);
  assert.equal(b.finalityVerified, false);
  const wrong = [{ ...priorState[0], previousNonce: priorState[0].vector }];
  for (const options of [
    { priorState: wrong },
    { priorState: [] },
    { swapPolicy },
    { priorState, swapPolicy: { ...swapPolicy, minOutputUnits: "999999" } },
  ])
    assert.throws(() => audit(record, options));
});

test("Reject mismatched bytes, invalid envelopes, unsupported formats and ignored pins", () => {
  for (const record of [native, vector("02-transfer")]) {
    const bytes = wire(record);
    bytes[bytes.length - 1] ^= 1;
    assert.throws(
      () => audit(record, { expectedWire: bytes }),
      /supplied wire/,
    );
    assert.throws(() =>
      audit({ ...record, transaction: [bytes.toString("base64"), "base64"] }),
    );
    assert.throws(() => audit({ ...record, signature: "wrong" }));
    assert.throws(() => audit({ ...record, version: 0 }));
    assert.throws(() => audit({ ...record, error: {} }));
    assert.throws(() => audit({ result: record }));
  }
  assert.throws(() => audit(payment.migration));
  assert.throws(() => audit(vector("01-join")));
  for (const options of [
    { expectedWire: undefined },
    { expectedWire: native.transaction[0] },
    { wire: wire(native) },
    { priorState },
  ])
    assert.throws(() => audit(native, options));
});

test("Reject conflicting execution claims, malformed account data and invalid CU counts", () => {
  const invalid = (patch) =>
    assert.throws(() =>
      audit({ ...native, meta: { ...native.meta, ...patch } }),
    );
  for (const computeUnitsConsumed of [
    null,
    0,
    "00150",
    1.5,
    -1,
    20001,
    "9007199254740992",
  ])
    invalid({ computeUnitsConsumed });
  invalid({ err: "AccountNotFound" });
  const hidden = Object.defineProperty({ ...native.meta }, "error", { value: null });
  assert.throws(() => audit({ ...native, meta: hidden }));
  invalid({ status: { Err: "InstructionError" } });
  invalid({ fee: 5001 });
  invalid({ preBalances: undefined });
  invalid({ postBalances: native.meta.preBalances });
  assert.throws(() => audit({ ...native, slot: -1 }));
  const r = vector("02-transfer");
  assert.throws(() =>
    audit({ ...r, meta: { ...r.meta, computeUnitsConsumed: 167951 } }),
  );
  assert.throws(() => audit({ ...r, meta: { ...r.meta, logMessages: [] } }));
});
