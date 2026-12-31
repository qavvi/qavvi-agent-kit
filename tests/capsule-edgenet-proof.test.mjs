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

// Substitute only the transport. Both records still pass through the RPC
// decoder, transaction verifier and the packaged command's error handling.
function compareProof(leg, change) {
  const mock = `
    import assert from "node:assert/strict";
    import { readFileSync } from "node:fs";
    const proof = JSON.parse(readFileSync(${JSON.stringify(path("edgenet-ml-dsa-transfer.json"))}));
    const input = proof[${JSON.stringify(leg)}];
    (${change})(input);
    const ids = [proof.transactionId, proof.migrationId];
    const calls = [];
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "https://edgenet.solana.com");
      const { method, params, id, jsonrpc } = JSON.parse(init.body);
      calls.push(method);
      if (calls.length === 1) {
        assert.equal(method, "getGenesisHash");
        return Response.json({ jsonrpc, id, result: proof.genesisHash });
      }
      assert.equal(method, "getTransaction");
      assert.deepEqual(params, [ids.shift(), {
        encoding: "base64", maxSupportedTransactionVersion: 2, commitment: "finalized",
      }]);
      return Response.json({ jsonrpc, id, result: calls.length === 2 ? proof.record : proof.migration });
    };
    process.on("exit", () => assert.equal(calls.length, ${leg === "record" ? 2 : 3}));
  `;
  return spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(mock),
    path("verify-edgenet.mjs"), "--settlement",
  ], { encoding: "utf8", timeout: 30000 });
}

test("the Edgenet proof compares both legs and stops on the first disagreement", () => {
  const ok = compareProof("migration", r => { r.meta.logMessages = ["provider text"]; });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).native.finalized, true);
  assert.ok(!ok.stdout.includes("provider text"));
  for (const leg of ["record", "migration"]) {
    for (const change of [
      r => { r.transactionIndex = 1; },
      r => { delete r.transactionIndex; },
      r => { r.meta.computeUnitsConsumed++; },
      r => { r.meta.computeUnitsConsumed = null; },
      r => { r.meta.preBalances[0]++; r.meta.postBalances[0]++; },
      r => { r.transactionId = "unexpected"; },
    ]) {
      const bad = compareProof(leg, change);
      assert.equal(bad.status, 1, leg + " " + change);
      assert.equal(bad.stdout, "");
      assert.match(bad.stderr, /^Edgenet verification failed\. [^\n]+\n$/);
    }
  }
});

test("a funding assertion cannot expose provider text in CLI errors", () => {
  const bad = compareProof("migration", r => { r.version = "private-provider-sentinel"; });
  assert.equal(bad.status, 1);
  assert.equal(bad.stdout, "");
  assert.ok(!bad.stderr.includes("private-provider-sentinel"));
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
