// Reconcile actual compiled-program test output against independent orders.
// Operates on synthetic records only. Never contacts an RPC or a wallet.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { rehearseLaunchGuard } from "../cli/launch-guard.mjs";
import { createPurchaseReader } from "../cli/guarded-report.mjs";
import { readPacket } from "../cli/vote-input.mjs";
import { inspectTypedTransaction } from "../src/capsules/typed-signers.js";
import { fields } from "../src/capsules/wire.js";
import { parseProjectJson } from "../src/project-json.mjs";
import {
  createGuardBalanceReader,
  createPurchaseSnapshotReader,
} from "../src/guarded-snapshot-inbox.mjs";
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
const hash = (data) => createHash("sha256").update(data).digest("hex");
const programSha256 = hash(
  readFileSync(join(process.env.SBF_OUT_DIR, "qavvi_launch_guard.so")),
);
// A single capture contains a result, a bank snapshot and a small wrapper.
// Check the original bytes before re-encoding either nested object for export.
const captureLimit = 256 * 1024;
function readCapture(token, outcome) {
  const file = join(directory, token + "-" + outcome + ".json");
  try {
    const bytes = readPacket(file, captureLimit);
    const capture = parseProjectJson(bytes, captureLimit);
    fields(capture, ["result", "snapshot", "source", "synthetic"]);
    assert.equal(capture.synthetic, true);
    assert.equal(capture.source, "mollusk");
    // This VM runs instructions in isolation and cannot report a block position.
    assert.ok(!Object.hasOwn(capture.result, "transactionIndex"));
    assert.equal(capture.snapshot.programSha256, programSha256);
    assert.equal(capture.result.slot, capture.snapshot.slot);
    return capture;
  } catch {
    // A syntax error or assertion can contain the raw fixture.
    throw Error(`Invalid ${token} ${outcome} capture.`);
  }
}

function checkPair(token) {
  const success = readCapture(token, "success");
  const failure = readCapture(token, "failure");
  try {
    return verifyPair(token, success, failure);
  } catch {
    throw Error(`Inconsistent ${token} VM captures.`);
  }
}

function verifyPair(token, success, failure) {
  const { result: record, snapshot } = success;
  const { result: rollback, snapshot: shortfall } = failure;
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
  assert.equal(record.slot, condition.slot);
  assert.equal(record.transaction[0], Buffer.from(wire).toString("base64"));
  const { computeUnitLimit } = inspectTypedTransaction(wire).config;
  for (const result of [record, rollback]) {
    const units = result.meta.computeUnitsConsumed;
    assert.ok(Number.isSafeInteger(units) && units > 0 && units <= computeUnitLimit);
  }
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
  checkRollback(record, snapshot, rollback, shortfall, terms.seller);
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
  return { token, order, record, snapshot, inspected };
}

function checkRollback(record, snapshot, rollback, shortfall, seller) {
  // typed_guard.rs moves exactly one raw unit from the vault to the
  // seller before the failed attempt. Everything else in the bank and
  // signed packet must match, even when the SDK stops at the error flag.
  const expected = structuredClone(record);
  const { meta } = expected;
  meta.err = { InstructionError: [0, "InsufficientFunds"] };
  meta.computeUnitsConsumed = rollback.meta.computeUnitsConsumed;
  meta.postBalances = meta.preBalances;
  for (const row of meta.preTokenBalances) {
    if (row.owner === seller) {
      assert.equal(row.uiTokenAmount.amount, "50000000");
      row.uiTokenAmount.amount = "50000001";
    } else if (row.owner === snapshot.guard.address) {
      row.uiTokenAmount.amount = "49999999";
    } else {
      assert.equal(row.uiTokenAmount.amount, "0");
    }
  }
  meta.postTokenBalances = meta.preTokenBalances;
  assert.deepEqual(rollback, expected);
  const bank = structuredClone(snapshot);
  const vault = Buffer.from(bank.vault.data, "base64");
  vault.writeBigUInt64LE(49999999n, 64);
  bank.vault.data = vault.toString("base64");
  assert.deepEqual(shortfall, bank);
}

const inboxes = new Map();
function exportPair({ token, order, record, snapshot, inspected }) {
  const inbox = resolve(token === "spl" && exportPath ? exportPath : directory);
  const { orderSha256 } = order;
  const write = (suffix, value) =>
    writeNew(join(inbox, orderSha256 + "." + suffix + ".json"), value);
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
}

function replayInbox(inbox, pins) {
  const manifest = JSON.stringify(pins, null, 2) + "\n";
  writeNew(join(inbox, "pins.json"), manifest);
  const approval = { directory: inbox, pinsSha256: hash(manifest) };
  const balance = createGuardBalanceReader(approval);
  const replay = createPurchaseSnapshotReader(approval);
  const standard = createPurchaseSnapshotReader(inbox);
  for (const { orderSha256, resultSha256 } of pins) {
    const checked = balance({ orderSha256 });
    assert.equal(checked.resultDigestChecked, true);
    assert.equal(checked.resultSha256, resultSha256);
    assert.equal(checked.snapshotMatched, undefined);
    assert.equal(checked.executionVerified, false);
    const report = replay({ orderSha256 });
    assert.deepEqual(report, standard({ orderSha256 }));
    assert.equal(report.resultDigestChecked, true);
    assert.equal(report.resultSha256, resultSha256);
    assert.equal(report.snapshotMatched, true);
    assert.equal(report.reportedBlockTimeStatus, "unavailable");
    assert.equal(report.locked, "50000000");
    assert.equal(report.executionVerified, false);
    assert.equal(report.programExecutionVerified, false);
  }
}

// Never expose SPL receipts or a success message for a rejected Token-2022
// capture. Only roll back files opened exclusively by this run.
const pairs = ["spl", "token2022"].map(checkPair);
const created = [];
function writeNew(file, content) {
  const fd = openSync(file, "wx", 0o600);
  try {
    created.push(file);
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

if (exportPath) mkdirSync(exportPath, { mode: 0o700 });
try {
  for (const pair of pairs) exportPair(pair);
  for (const [inbox, pins] of inboxes) replayInbox(inbox, pins);
} catch (error) {
  for (const file of created.reverse()) unlinkSync(file);
  if (exportPath) rmdirSync(exportPath);
  throw error;
}
for (const { token, order, inspected } of pairs) {
  console.log(
    "Launch Guard",
    token,
    "matched simulated payment, delivery and pinned lock. Rejected shortfall, rollback and altered success flag.",
    order.orderSha256,
    "snapshot SHA-256",
    inspected.snapshotSha256,
  );
}
