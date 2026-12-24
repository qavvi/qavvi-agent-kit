// Reconcile actual compiled-program test output against independent orders.
// Operates on synthetic records only. Never contacts an RPC or a wallet.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { rehearseLaunchGuard } from "../cli/launch-guard.mjs";
import { createPurchaseReader } from "../cli/guarded-report.mjs";
import {
  prepareGuardedOrder,
  verifyGuardedOrderReport,
} from "../src/launch-guard-sdk.mjs";

const [directory, exportPath] = process.argv.slice(2);
if (!directory || process.argv.length > 4)
  throw Error(
    "Expected VM evidence directory and optional fresh output directory.",
  );
if (exportPath) mkdirSync(exportPath, { mode: 0o700 });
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
    return fixture.result;
  };
  const record = read("success");
  const rollback = read("failure");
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
  write("result", JSON.stringify(record, null, 2) + "\n");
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
    "matched simulated payment and delivery. Rejected rollback and altered success flag.",
    orderSha256,
  );
}
