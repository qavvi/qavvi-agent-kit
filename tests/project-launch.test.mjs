import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import bs58 from "bs58";
import { verifyProjectHistory } from "../src/project-history.mjs";

// These public vectors were signed offline by the Launchpad implementation.
// No wallet, private signing material or live RPC is needed for these tests.
const fixture = (name) =>
  JSON.parse(
    readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"),
  );
const launches = [
  fixture("project-launch"),
  ...fixture("project-launch-profiles"),
];
const verify = (bundle) =>
  verifyProjectHistory(bundle, { expectedMint: bundle.mint });

function rejectChange(bundle, reason, change) {
  const copy = structuredClone(bundle);
  change(copy.rows[0]);
  assert.throws(() => verify(copy), /Could not verify project history/, reason);
}

for (const [index, bundle] of launches.entries()) {
  const [row] = bundle.rows;
  const { payload } = row.record;
  const { execution } = row.proof;
  const version = payload.feeTable ? 0 : "legacy";
  const mode = payload.sponsor
    ? "sponsored"
    : payload.buyLamports
      ? "buy"
      : "plain";
  const profile = `${version === 0 ? "split" : "legacy"} ${mode}`;
  const other = launches[(index + 1) % launches.length].rows[0].proof;
  const wire = Buffer.from(execution.transaction[0], "base64");
  const signatures = payload.sponsor ? 3 : 2;
  const messageStart = 1 + signatures * 64;

  test(`${profile} binds the signed launch without asserting chain state`, () => {
    const report = verify(bundle);
    assert.equal(report.status, "baseline");
    assert.equal(report.kind, "launch");
    assert.equal(report.signaturesVerified, true);
    assert.equal(report.chainStateVerified, false);
    assert.equal(report.launch.signature, row.proof.signature);
    assert.equal(report.launch.messageHash, payload.messageHash);
    assert.equal(execution.version, version);
    assert.equal(wire[0], signatures);
    assert.equal(report.launch.signature, bs58.encode(wire.subarray(1, 65)));
    assert.equal(
      report.launch.messageHash,
      createHash("sha256").update(wire.subarray(messageStart)).digest("hex"),
    );
  });

  test(`${profile} rejects altered message bytes and each invalid transaction signature`, () => {
    rejectChange(bundle, "metadata URI in the signed message", ({ proof }) => {
      const bytes = Buffer.from(wire);
      const start = bytes.indexOf(payload.uri);
      assert.ok(start >= messageStart);
      bytes[start + payload.uri.length - 1] ^= 1;
      proof.execution.transaction[0] = bytes.toString("base64");
    });
    for (let i = 0; i < signatures; i++) {
      rejectChange(bundle, `transaction signature ${i}`, ({ proof }) => {
        const bytes = Buffer.from(wire);
        bytes[1 + i * 64 + 32] ^= 1;
        proof.execution.transaction[0] = bytes.toString("base64");
        // Keep the transaction ID consistent even for a damaged payer signature.
        proof.signature = bs58.encode(bytes.subarray(1, 65));
      });
    }
  });

  test(`${profile} rejects missing or mismatched proofs and failed executions`, () => {
    rejectChange(bundle, "missing proof", (r) => {
      delete r.proof;
    });
    rejectChange(bundle, "another signed launch", (r) => {
      r.proof = structuredClone(other);
    });
    rejectChange(bundle, "different transaction ID", ({ proof }) => {
      proof.signature = other.signature;
    });
    rejectChange(bundle, "wrong transaction version", ({ proof }) => {
      proof.execution.version = version === 0 ? "legacy" : 0;
    });
    rejectChange(bundle, "execution error", ({ proof }) => {
      proof.execution.meta.err = { InstructionError: [1, "InvalidArgument"] };
    });
  });

  if (!payload.sponsor) continue;
  test(`${profile} reconciles sponsor debits, fees and destination balances`, () => {
    rejectChange(bundle, "missing balances", ({ proof }) => {
      delete proof.execution.meta.preBalances;
    });
    rejectChange(bundle, "incomplete balances", ({ proof }) => {
      proof.execution.meta.postBalances.pop();
    });
    rejectChange(bundle, "wrong sponsor debit", ({ proof }) => {
      proof.execution.meta.postBalances[0]++;
    });
    rejectChange(bundle, "wrong fee with matching total debit", ({ proof }) => {
      const meta = proof.execution.meta;
      meta.fee++;
      meta.postBalances[0]--;
    });
    rejectChange(bundle, "creator retains part of sponsorship", ({ proof }) => {
      // Both sponsored vectors list the sponsor, creator and mint in that order.
      const { postBalances } = proof.execution.meta;
      postBalances[1]++;
      postBalances[2]--;
    });
  });
}
