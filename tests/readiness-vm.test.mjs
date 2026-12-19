import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { beforeEach, test } from "node:test";
import { replayReadinessVm } from "../cli/readiness-vm.mjs";
import { verifyReadinessExecution } from "../src/capsules/readiness-execution.js";

const load = createRequire(import.meta.url);
let skip = false;
try {
  load.resolve("litesvm");
  load.resolve("@solana/kit");
} catch {
  skip =
    "Install litesvm@1.6.4 and @solana/kit@8.7.0 to run VM integration tests.";
}
const read = (path) =>
  JSON.parse(readFileSync(new URL("../" + path, import.meta.url), "utf8"));
const sample = read("benchmarks/readiness-transfer.json");
const benchmark = read("benchmarks/edgenet-001.json");
const wire = (record) => Buffer.from(record.transaction[0], "base64");

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
});

test("rejects bad signatures, mismatched evidence and unsupported programs before loading the VM", async () => {
  const edited = structuredClone(sample);
  const changed = wire(edited);
  changed[changed.length - 1] ^= 1;
  edited.transaction[0] = changed.toString("base64");
  await assert.rejects(replayReadinessVm(changed, edited), /signature/);
  await assert.rejects(
    replayReadinessVm(wire(sample), benchmark.attempts[0].record),
    /mismatch/,
  );
  const fake = structuredClone(sample);
  fake.meta.postBalances[0]++;
  fake.meta.postBalances[1]--;
  await assert.rejects(replayReadinessVm(wire(fake), fake), /balance mismatch/);
  const swap = read("examples/solana/edgenet-ml-dsa-swap.json");
  await assert.rejects(
    replayReadinessVm(wire(swap.record), swap.record),
    /ordinary signed SOL/,
  );
});

if (skip) {
  test("a valid request without the optional dependencies explains how to install them", async () => {
    await assert.rejects(
      replayReadinessVm(wire(sample), sample),
      /Install optional packages/,
    );
  });
}

test(
  "the first benchmark pair reproduces both balance changes in isolated VMs",
  { skip },
  async () => {
    for (const {
      record,
      scheme,
      transactionId,
      sender,
      recipient,
    } of benchmark.attempts.slice(0, 2)) {
      const native = scheme === "mlDsa44";
      const result = await replayReadinessVm(wire(record), record);
      assert.equal(
        result.method,
        native ? "translated-v2-to-legacy" : "original",
      );
      assert.equal(result.transactionId, transactionId);
      assert.equal(result.originalSignaturesVerified, true);
      assert.equal(result.vmSignatureVerification, !native);
      assert.equal(result.vmBlockhashCheck, false);
      assert.equal(result.balancesMatch, true);
      assert.equal(result.payer, sender);
      assert.equal(result.recipient, recipient);
      assert.equal(result.lamports, "1000000");
      assert.equal(result.feeLamports, "5000");
      assert.deepEqual(result.preBalances, record.meta.preBalances.map(String));
      assert.deepEqual(
        result.postBalances,
        record.meta.postBalances.map(String),
      );
      assert.deepEqual(result.deltas, ["-1005000", "1000000", "0"]);
      assert.equal(result.vmComputeUnitsConsumed, "150");
      assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
    }
    assert.equal(globalThis.fetch.mock.callCount(), 0);
  },
);

test(
  "the readiness transfer discloses v2 reconstruction and uses VM observations",
  { skip },
  async () => {
    const record = structuredClone(sample);
    // Compute figures in an unauthenticated snapshot cannot serve as VM results.
    record.meta.computeUnitsConsumed = 9876;
    const result = await replayReadinessVm(wire(record), record);
    assert.equal(result.format, "v2");
    assert.equal(result.vmComputeUnitsConsumed, "150");
    assert.deepEqual(result.preBalances, ["3010000", "0", "1"]);
    assert.deepEqual(result.postBalances, ["2005000", "1000000", "1"]);
    assert.match(result.limitations.join(" "), /legacy reconstruction/);
    assert.match(result.limitations.join(" "), /freshness/);
  },
);

test(
  "a signed v0 transfer retains its original message and signature",
  { skip },
  async () => {
    const { wire: encoded, intent } = read(
      "examples/solana/settlement-demo/expected.json",
    );
    const { execution } = read(
      "examples/solana/settlement-demo/proof.json",
    ).receipt;
    const record = {
      version: 0,
      slot: 1250,
      transaction: [encoded, "base64"],
      meta: {
        err: null,
        fee: 5000,
        preBalances: execution.preBalances.map(Number),
        postBalances: execution.postBalances.map(Number),
      },
    };
    const result = await replayReadinessVm(wire(record), record);
    assert.equal(result.format, "v0");
    assert.equal(result.transactionId, intent.transactionId);
    assert.equal(result.vmSignatureVerification, true);
    assert.equal(result.method, "original");
    assert.deepEqual(result.postBalances, execution.postBalances);
  },
);

test(
  "the VM rejects a non-rent-exempt payer even when the arithmetic matches",
  { skip },
  async () => {
    const record = structuredClone(sample);
    record.meta.preBalances[0] = 1_006_000;
    record.meta.postBalances[0] = 1_000;
    assert.equal(
      verifyReadinessExecution(wire(record), record).balanceReplayVerified,
      true,
    );
    await assert.rejects(
      replayReadinessVm(wire(record), record),
      /LiteSVM rejected/,
    );
  },
);
