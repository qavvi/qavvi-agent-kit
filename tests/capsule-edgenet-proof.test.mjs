import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { inspectEdgenetSettlement } from "../src/capsules/edgenet-settlement.js";
import { inspectTypedTransaction } from "../src/capsules/typed-signers.js";

const path = (name) =>
  fileURLToPath(new URL("../examples/solana/" + name, import.meta.url));
const proof = JSON.parse(
  readFileSync(path("edgenet-ml-dsa-transfer.json"), "utf8"),
);
const wire = Buffer.from(proof.record.transaction[0], "base64");
const expected = {
  sender: proof.sender,
  recipient: proof.recipient,
  lamports: proof.lamports,
  transactionId: proof.transactionId,
  wire,
};

function offline(script, args = [], input = "") {
  const guard =
    "data:text/javascript," +
    encodeURIComponent(
      'globalThis.fetch=()=>{throw new Error("unexpected network access")}',
    );
  return spawnSync(
    process.execPath,
    ["--import", guard, path(script), ...args],
    { encoding: "utf8", timeout: 30000, input },
  );
}

test("the historical review checker fails closed and never echoes private input", () => {
  const sentinel = "do-not-echo-this-opening";
  for (const input of [
    sentinel,
    JSON.stringify({ policy: { sender: sentinel } }),
    sentinel.repeat(4000),
  ]) {
    const run = offline("verify-edgenet.mjs", ["--private-review"], input);
    assert.equal(run.status, 1);
    assert.equal(run.stdout, "");
    assert.ok(!run.stderr.includes(sentinel));
  }
});

test("recorded Edgenet transfer has a single native ML-DSA-44 payer and no Ed25519 cosigner", () => {
  const typed = inspectTypedTransaction(wire);
  assert.equal(typed.allMlDsa44, true);
  assert.equal(typed.signers.length, 1);
  assert.equal(typed.feePayer.address, proof.sender);
  assert.equal(typed.signaturesVerified, true);
  const result = inspectEdgenetSettlement(proof.record, expected);
  assert.equal(
    result.transactionId,
    "5f106b7314e9fca327378d3152627dc1067c07ea6b8dea9d8da6f4146e7d20b1",
  );
  assert.equal(result.slot, 555506);
  assert.equal(result.payerDebitLamports, 1005000);
  assert.equal(result.recipientCreditLamports, 1000000);
  assert.equal(result.feeLamports, 5000);
  assert.equal(result.finalized, false);
  const changed = Buffer.from(wire);
  changed[156] ^= 1;
  assert.throws(() =>
    inspectEdgenetSettlement(proof.record, { ...expected, wire: changed }),
  );
});

test("public example verifies both stages offline without asserting hardware or fresh finality", () => {
  const run = offline("verify-edgenet.mjs");
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.funding.scheme, "Ed25519");
  assert.equal(report.funding.slot, 555480);
  assert.equal(report.funding.signatureVerified, true);
  assert.equal(report.native.feePayerScheme, "ML-DSA-44");
  assert.equal(report.native.finalized, false);
  assert.equal(report.privateReviewChecked, false);
});

test("public verifier refuses writes and the disposable pilot requires explicit opt-in", () => {
  assert.equal(offline("verify-edgenet.mjs", ["--send-on-edgenet"]).status, 2);
  assert.equal(
    offline("edgenet-pilot.mjs", ["--send-on-edgenet", "--mainnet"]).status,
    2,
  );
  assert.equal(offline("edgenet-pilot.mjs").status, 0);
  assert.equal(offline("readiness.mjs", ["--send"]).status, 2);
});
