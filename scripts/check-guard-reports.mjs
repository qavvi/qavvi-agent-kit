// Reconcile actual compiled-program test output against independent orders.
// Operates on synthetic records only. Never contacts an RPC or a wallet.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { rehearseLaunchGuard } from "../cli/launch-guard.mjs";
import { createPurchaseReader } from "../cli/guarded-report.mjs";
import { createPurchaseSnapshotReader } from "../src/guarded-snapshot-inbox.mjs";
import {
  prepareGuardedOrder,
  verifyGuardedOrderReport,
  verifyGuardedOrderSnapshot,
} from "../src/launch-guard-sdk.mjs";

const [directory, exportPath] = process.argv.slice(2);
if (!directory || process.argv.length > 4)
  throw Error(
    "Expected VM evidence directory and optional fresh output directory.",
  );
if (exportPath) mkdirSync(exportPath, { mode: 0o700 });
const hash = (data) => createHash("sha256").update(data).digest("hex");
const programSha256 = hash(
  readFileSync(join(process.env.SBF_OUT_DIR, "qavvi_launch_guard.so")),
);
const inboxes = new Map();
for (const token of ["spl", "token2022"]) {
  const {
    policy,
    condition,
    typedTerms: terms,
    typed: wire,
    keys: publicKeys,
  } = rehearseLaunchGuard(token === "token2022");
  const order = prepareGuardedOrder({
    policy,
    condition,
    terms,
    wire,
    publicKeys,
    maxFeeLamports: "0",
  });
  const read = (name) => {
    const fixture = JSON.parse(
      readFileSync(join(directory, token + "-" + name + ".json"), "utf8"),
    );
    assert.equal(fixture.synthetic, true);
    assert.equal(fixture.source, "mollusk");
    assert.equal(
      fixture.result.transaction[0],
      Buffer.from(wire).toString("base64"),
    );
    assert.equal(fixture.snapshot.programSha256, programSha256);
    return fixture;
  };
  const { result: record, snapshot } = read("success");
  const { result: rollback, snapshot: shortfall } = read("failure");
  // Here the local test runner is the observer. Compare both bank captures
  // to the very same successful balance report and signed packet.
  const compare = (capture) => {
    const snapshotJson = JSON.stringify(capture);
    return verifyGuardedOrderSnapshot({
      ...order,
      record,
      snapshotJson,
      snapshotSha256: hash(snapshotJson),
      programSha256,
    });
  };
  const inspected = compare(snapshot);
  assert.equal(inspected.reportedBlockTimeStatus, "unavailable");
  assert.equal(inspected.locked, "50000000");
  assert.equal(inspected.horizonEnd, 1800003600);
  assert.equal(inspected.pendingAmount, "0");
  assert.equal(inspected.programExecutionVerified, false);
  assert.throws(() => compare(shortfall), /Too few tokens locked/);
  const verified = verifyGuardedOrderReport({ ...order, record });
  assert.equal(verified.feeLamports, "0");
  assert.equal(verified.buyerDebitLamports, "20000000");
  assert.equal(verified.amount, "1000000");
  assert.equal(verified.vaultBalance, "50000000");
  assert.equal(verified.finalityVerified, false);
  assert.deepEqual(rollback.meta.err, {
    InstructionError: [0, "InsufficientFunds"],
  });
  assert.deepEqual(rollback.meta.preBalances, rollback.meta.postBalances);
  assert.deepEqual(
    rollback.meta.preTokenBalances,
    rollback.meta.postTokenBalances,
  );
  assert.throws(
    () => verifyGuardedOrderReport({ ...order, record: rollback }),
    /did not report success/,
  );
  // A forged success flag must still fail accounting checks.
  rollback.meta.err = null;
  assert.throws(
    () => verifyGuardedOrderReport({ ...order, record: rollback }),
    /Balances disagree/,
  );
  const inbox = resolve(token === "spl" && exportPath ? exportPath : directory);
  const { orderSha256 } = order;
  const write = (suffix, value) =>
    writeFileSync(join(inbox, orderSha256 + "." + suffix + ".json"), value, {
      flag: "wx",
      mode: 0o600,
    });
  write("order", order.orderJson);
  const resultJson = JSON.stringify(record, null, 2) + "\n";
  write("result", resultJson);
  write("snapshot", JSON.stringify(snapshot));
  // This test harness is the local VM observer. Pin these specific bytes,
  // including the result formatting and the program used in this build.
  if (!inboxes.has(inbox)) inboxes.set(inbox, []);
  inboxes.get(inbox).push({
    orderSha256,
    resultSha256: hash(resultJson),
    snapshotSha256: inspected.snapshotSha256,
    programSha256,
  });
  const report = createPurchaseReader(inbox)({ orderSha256 });
  assert.equal(report.reportedBalancesMatch, true);
  assert.equal(report.feeFreeRehearsal, true);
  assert.equal(report.finalityVerified, false);
  if (token === "spl") {
    // Check the published replay against the fresh VM. The file digest
    // covers compute cost and formatting, which may differ by build.
    const archived = createPurchaseReader(
      resolve("examples/solana/launch-guard"),
    )({ orderSha256 });
    assert.deepEqual(
      { ...archived, resultSha256: report.resultSha256 },
      report,
    );
  }
  console.log(
    "Launch Guard",
    token,
    "matched simulated payment, delivery and pinned lock. Rejected shortfall, rollback and altered success flag.",
    orderSha256,
    "snapshot SHA-256",
    inspected.snapshotSha256,
  );
}

for (const [inbox, pins] of inboxes) {
  writeFileSync(
    join(inbox, "pins.json"),
    JSON.stringify(pins, null, 2) + "\n",
    {
      flag: "wx",
      mode: 0o600,
    },
  );
  const replay = createPurchaseSnapshotReader(inbox);
  for (const { orderSha256, resultSha256 } of pins) {
    const report = replay({ orderSha256 });
    assert.equal(report.resultDigestChecked, true);
    assert.equal(report.resultSha256, resultSha256);
    assert.equal(report.snapshotMatched, true);
    assert.equal(report.reportedBlockTimeStatus, "unavailable");
    assert.equal(report.locked, "50000000");
    assert.equal(report.executionVerified, false);
    assert.equal(report.programExecutionVerified, false);
  }
}
