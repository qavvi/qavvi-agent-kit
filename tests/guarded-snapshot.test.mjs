import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  prepareGuardedOrder,
  verifyGuardedOrderReport,
  verifyGuardedOrderSnapshot as verify,
} from "qavvi-agent-kit/solana/launch-guard";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";
import { guardedSettlementFixture } from "./helpers/guarded-settlement.mjs";

const orderSha256 =
  "2b365f30287ac89f32c81febcefcc7ea5abc4df7554bbae03132a2923a2d2083";
const programSha256 =
  "df4b17fec084fa2e8d21bb49bcd753bbdb2ab00bdcc7805e452f57c53a8b3b5b";
const snapshotSha256 =
  "454574b4e0ac310e9a8b31e2652526e756e3cd52b2af3c8b0ec73d053bb3b432";
const read = (kind) =>
  readFileSync(
    `examples/solana/launch-guard/${orderSha256}.${kind}.json`,
    "utf8",
  );
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const snapshotJson = read("snapshot");
const snapshot = JSON.parse(snapshotJson);
const order = {
  orderJson: read("order"),
  orderSha256,
  record: JSON.parse(read("result")),
};
const sample = {
  ...order,
  snapshotJson,
  snapshotSha256,
  programSha256,
};

// Repin changed bytes to exercise the consistency checks after hashing.
function repin(changes) {
  const json = JSON.stringify({ ...snapshot, ...changes });
  return { ...sample, snapshotJson: json, snapshotSha256: hash(json) };
}

function changedData(account, edit) {
  const data = Buffer.from(snapshot[account].data, "base64");
  edit(data);
  return { ...snapshot[account], data: data.toString("base64") };
}

test("a matching snapshot adds lock details without upgrading reported evidence", (t) => {
  const network = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
  const result = verify(sample);
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(result, {
    ...verifyGuardedOrderReport(order),
    evidence: "reported-balances",
    executionVerified: false,
    finalityVerified: false,
    custodyVerified: false,
    programExecutionVerified: false,
    snapshotMatched: true,
    reportedBlockTimeStatus: "unavailable",
    programSha256,
    snapshotSha256,
    now: 1_800_000_000,
    horizonEnd: 1_800_003_600,
    locked: "50000000",
    pendingAmount: "0",
    nonce: "0",
    executeAfter: 0,
  });
  assert.equal(network.mock.callCount(), 0);
});

test("a second valid order for the same guard requires its own signed packet digest", () => {
  const { record, ...approval } = guardedSettlementFixture();
  const legacy = { ...prepareGuardedOrder(approval), record };
  const { accountKeys } = inspectReadiness(approval.wire);
  for (const { address, lamports } of [
    snapshot.guard,
    snapshot.mint,
    snapshot.vault,
  ]) {
    const index = accountKeys.indexOf(address);
    record.meta.preBalances[index] = record.meta.postBalances[index] = lamports;
  }
  assert.equal(verifyGuardedOrderReport(legacy).version, "legacy");
  assert.throws(() => verify({ ...sample, ...legacy }));
  const matched = verify({
    ...repin({ wireSha256: hash(approval.wire) }),
    ...legacy,
  });
  assert.equal(matched.version, "legacy");
  assert.equal(matched.feeLamports, "10000");
});

test("the observation must match the reported slot and any reported clock time", () => {
  const check = (patch) =>
    verify({ ...sample, record: { ...sample.record, ...patch } });
  const later = { ...sample.record, slot: snapshot.slot + 1 };
  assert.equal(
    verifyGuardedOrderReport({ ...order, record: later }).slot,
    later.slot,
  );
  assert.throws(() => check(later));
  assert.ok(!Object.hasOwn(sample.record, "blockTime"));
  const absent = verify(sample);
  assert.equal(absent.reportedBlockTimeStatus, "unavailable");
  assert.deepEqual(check({ blockTime: null }), absent);
  for (const blockTime of [snapshot.now, String(snapshot.now)]) {
    assert.deepEqual(check({ blockTime }), {
      ...absent,
      reportedBlockTimeStatus: "matched",
    });
  }
  for (const blockTime of [
    snapshot.now - 1,
    String(snapshot.now + 1),
    "0" + snapshot.now,
  ])
    assert.throws(() => check({ blockTime }), /snapshot mismatch/);
});

test("balance-only checks never report a comparison to a snapshot clock", () => {
  const balances = verifyGuardedOrderReport(order);
  assert.ok(!Object.hasOwn(balances, "reportedBlockTimeStatus"));
  for (const blockTime of [null, snapshot.now, snapshot.now - 1]) {
    const record = { ...order.record, blockTime };
    assert.deepEqual(verifyGuardedOrderReport({ ...order, record }), balances);
  }
});

test("pin the program address, binary, order and exact compact observation bytes", () => {
  for (const key of ["orderSha256", "programSha256", "snapshotSha256"]) {
    for (const pin of [undefined, "0".repeat(64)])
      assert.throws(() => verify({ ...sample, [key]: pin }), key);
  }
  assert.throws(() =>
    verify(repin({ format: "qavvi.launch-guard.snapshot.v2" })),
  );
  assert.throws(() => verify(repin({ program: snapshot.mint.owner })));
  assert.throws(() => verify(repin({ programSha256: orderSha256 })));
  assert.throws(() =>
    verify({ ...repin({ programSha256: "bad" }), programSha256: "bad" }),
  );
  const changed = repin({ now: snapshot.now + 1 });
  assert.equal(verify(changed).horizonEnd, snapshot.now + 3601);
  assert.throws(() => verify({ ...changed, snapshotSha256 }));
  for (const json of [
    snapshotJson + "\n",
    '{"slot":0,' + snapshotJson.slice(1),
  ]) {
    assert.throws(() =>
      verify({ ...sample, snapshotJson: json, snapshotSha256: hash(json) }),
    );
  }
});

test("reject malformed account bytes, substituted accounts and lamport disagreement", () => {
  // Set unused padding bits. The noncanonical string decodes to the same mint.
  const data = snapshot.mint.data.replace(/A==$/, "B==");
  assert.throws(() => verify(repin({ mint: { ...snapshot.mint, data } })));
  for (const name of ["guard", "mint", "vault"]) {
    const account = snapshot[name];
    for (const patch of [
      { data: account.data.slice(4) },
      { data: account.data + "\n" },
      { address: snapshot.program },
      { owner: snapshot.guard.address },
      { executable: true },
      { lamports: Number(account.lamports) },
      { lamports: String(BigInt(account.lamports) + 1n) },
    ]) {
      assert.throws(
        () => verify(repin({ [name]: { ...account, ...patch } })),
        name + "." + Object.keys(patch)[0],
      );
    }
  }
});

test("a repinned withdrawal history, mint precision or vault amount cannot change the sale", () => {
  // Valid state after one completed withdrawal, but the signed nonce is zero.
  const guard = changedData("guard", (data) => {
    data.writeBigUInt64LE(1n, 128);
    data.writeBigUInt64LE(BigInt(snapshot.now + 86400), 152);
  });
  assert.throws(() => verify(repin({ guard })), /nonce changed/);
  const mint = changedData("mint", (data) => data.writeUInt8(7, 44));
  assert.throws(() => verify(repin({ mint })));
  // Still above the signed floor, but inconsistent with the unchanged report.
  const vault = changedData("vault", (data) =>
    data.writeBigUInt64LE(50_000_001n, 64),
  );
  assert.throws(() => verify(repin({ vault })));
});

test("mint supply must cover all three balances, including existing buyer tokens above 2^53", () => {
  const record = structuredClone(sample.record);
  const buyer = JSON.parse(sample.orderJson).terms.buyer;
  const existing = 9_007_199_254_740_993n;
  for (const rows of [
    record.meta.preTokenBalances,
    record.meta.postTokenBalances,
  ]) {
    const { uiTokenAmount } = rows.find((row) => row.owner === buyer);
    uiTokenAmount.amount = String(existing + BigInt(uiTokenAmount.amount));
  }
  const total = existing + 100_000_000n;
  const check = (supply) => {
    const mint = changedData("mint", (data) =>
      data.writeBigUInt64LE(supply, 36),
    );
    return verify({ ...repin({ mint }), record });
  };
  assert.equal(check(total).snapshotMatched, true);
  assert.throws(() => check(total - 1n));
});

test("a matching observation cannot rescue a failed or inconsistent settlement", () => {
  const record = structuredClone(sample.record);
  record.meta.err = { InstructionError: [0, "InsufficientFunds"] };
  assert.throws(() => verify({ ...sample, record }), /did not report success/);
  record.meta.err = null;
  record.meta.postBalances[0]++;
  assert.throws(() => verify({ ...sample, record }), /Balances disagree/);
});
