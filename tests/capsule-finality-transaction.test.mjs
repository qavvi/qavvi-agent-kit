import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createDemoInclusion } from "../scripts/finality-fec.mjs";
import {
  createTransactionInclusion,
  verifyTransactionInclusion,
  verifyFinalizedTransaction,
  verifyFinalizedTransfer,
  issueFinalityReceipt,
  verifySettlementArchive,
} from "../src/capsules/finality.js";
import {
  startFinalityServer,
  openFinalityIndex,
} from "../src/capsules/finality-service.js";
const archiveDir = fileURLToPath(
  new URL("../examples/solana/settlement-demo/", import.meta.url),
);
const read = (name) =>
  JSON.parse(readFileSync(join(archiveDir, name + ".json"), "utf8"));
const archive = () => ({
  trust: read("trust"),
  expected: read("expected"),
  proof: read("proof"),
});
const raw = (s) => Buffer.from(s, "base64");
const encode = (b) => Buffer.from(b).toString("base64");
function specimen() {
  const {
    trust,
    expected: { target, wire, intent, replayPublicKey },
    proof: { inclusion, bundle, receipt },
  } = archive();
  const options = { trust, target, wire: raw(wire), inclusion, bundle };
  const execution = { ...receipt.execution, wire: raw(receipt.execution.wire) };
  return {
    options,
    execution,
    intent,
    receipt,
    replayPublicKey: raw(replayPublicKey),
  };
}
function temporary(t) {
  const path = mkdtempSync(join(tmpdir(), "qavvi-tx-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("build a portable entry proof from a full synthetic slot and verify it against the independent block ID", () => {
  const {
    options: {
      wire,
      trust: { shredVersion },
      target,
    },
  } = specimen();
  const {
    fullDataShreds,
    firstShredIndex,
    proof: { parentSlot, parentBlockId },
  } = createDemoInclusion(wire, target.slot, shredVersion);
  const dataShreds = fullDataShreds.map(raw);
  const options = {
    target: { ...target, shredVersion },
    dataShreds,
    firstShredIndex,
    parentSlot,
    parentBlockId,
    wire,
  };
  const proof = createTransactionInclusion(options);
  assert.equal(proof.dataShreds.length, 32);
  assert.equal(proof.fecRoots.length, 3);
  assert.equal(proof.previousShred, fullDataShreds[31]);
  assert.equal(
    verifyTransactionInclusion(proof, options.target, wire).firstShredIndex,
    32,
  );
  for (const changes of [
    { dataShreds: dataShreds.slice(1) },
    { dataShreds: dataShreds.slice(0, -32) },
    { firstShredIndex: 0 },
    { firstShredIndex: 1 },
    { firstShredIndex: 64 },
    { parentSlot: "1250" },
    { parentBlockId: target.blockId },
    { target: { ...options.target, shredVersion: 0 } },
  ])
    assert.throws(() => createTransactionInclusion({ ...options, ...changes }));
  dataShreds[95][103] ^= 1;
  assert.throws(() => createTransactionInclusion(options));
  assert.equal(
    verifyTransactionInclusion(proof, options.target, wire).entryIndex,
    0,
  );
});

test("physical transaction inclusion never supplies an execution result", async () => {
  const { options, execution, intent } = specimen();
  const result = await verifyFinalizedTransaction(options);
  assert.equal(result.transactionInclusionVerified, true);
  assert.equal(result.executionCommittedByBlock, false);
  assert.equal(result.executionVerified, false);
  assert.equal(result.settlementVerified, false);
  assert.equal(result.location.transactionIndex, 0);
  assert.equal(result.networkActivationVerified, false);
  assert.ok(Object.isFrozen(result.location));
  await assert.rejects(verifyFinalizedTransfer({ ...options, intent }));
  await assert.rejects(
    verifyFinalizedTransfer({ ...options, intent, replay: async () => true }),
  );
  await assert.rejects(
    verifyFinalizedTransfer({
      ...options,
      intent,
      replay: async () => ({ ...execution, retained: false }),
    }),
  );
  const settled = await verifyFinalizedTransfer({
    ...options,
    intent,
    replay: async (loc) => {
      assert.deepEqual(loc, result.location);
      assert.equal(loc.wire, undefined);
      return execution;
    },
  });
  assert.equal(settled.executionSource, "trusted-local-replay");
  assert.equal(settled.transfer.recipientCreditLamports, "10000000");
  assert.equal(settled.transfer.payerDebitLamports, "10005000");
  assert.equal(settled.transfer.signatureScheme, "Ed25519");
  assert.equal(settled.replayKeySha256, null);
});

test("a service supplies only the block proof. All pins and transfer data are captured before I/O", async (t) => {
  const {
    options: { bundle, ...options },
    intent,
    receipt,
    replayPublicKey,
  } = specimen();
  const index = openFinalityIndex({
    trust: options.trust,
    epochs: bundle.epochs,
    path: join(temporary(t), "state.sqlite"),
  });
  const token = randomBytes(32).toString("hex");
  const server = await startFinalityServer({ observer: index, token });
  try {
    const input = {
      ...options,
      service: { token, baseURL: server.baseURL },
      intent,
      receipt,
      replayPublicKey,
    };
    await assert.rejects(verifyFinalizedTransfer(input), /not found/);
    for (const packet of bundle.proofs[0].chunks) index.push(raw(packet));
    await assert.rejects(
      verifyFinalizedTransfer({ ...input, bundle }),
      /exactly one/,
    );
    const pending = verifyFinalizedTransfer(input);
    options.trust.epochDigests.fill("0".repeat(64));
    options.target.slot = "1000";
    options.wire.fill(0);
    options.inclusion.dataShreds.length = 0;
    intent.lamports = "1";
    replayPublicKey.fill(0);
    receipt.execution.preBalances[0] = "1";
    receipt.signature = "";
    const result = await pending;
    assert.equal(result.slot, "1250");
    assert.equal(result.transfer.lamports, "10000000");
    assert.equal(result.executionSource, "pinned-replay-receipt");
    assert.ok(result.settlementVerified);
  } finally {
    await server.close();
    index.close();
  }
});

test("independently pinned archive refuses substitutions at every boundary", async () => {
  const verified = await verifySettlementArchive(archive());
  assert.equal(verified.certificate.current.signed, "60");
  assert.equal(verified.certificate.next.signed, "66");
  assert.equal(verified.transfer.feeLamports, "5000");
  const change = (text) => {
    const bytes = raw(text);
    bytes[97] ^= 1;
    return encode(bytes);
  };
  for (const mutate of [
    ({ proof }) => proof.bundle.proofs[0].chunks.splice(0, 3),
    ({ trust }) => (trust.epochDigests[0] = "0".repeat(64)),
    ({ expected }) => (expected.target.slot = "1251"),
    ({ proof }) => (proof.inclusion.previousShred = null),
    ({ proof }) =>
      (proof.inclusion.dataShreds[0] = change(proof.inclusion.dataShreds[0])),
    ({ expected }) => (expected.wire = change(expected.wire)),
    ({ expected }) => (expected.intent.lamports = "10000001"),
    ({ expected }) => (expected.intent.maxFeeLamports = "4999"),
    ({ expected }) =>
      (expected.replayPublicKey = change(expected.replayPublicKey)),
    ({ proof }) => (proof.receipt.signature = change(proof.receipt.signature)),
    ({ proof }) => (proof.receipt.format = "other"),
    ({ proof }) => (proof.receipt.execution.transactionIndex = 1),
    ({ proof }) => (proof.receipt.execution.retained = false),
    ({ proof }) => (proof.receipt.execution.err = "failed"),
    ({ proof }) => {
      proof.receipt.execution.preBalances[2] = "2";
      proof.receipt.execution.postBalances[2] = "2";
    },
    ({ proof, expected }) => (proof.replayPublicKey = expected.replayPublicKey),
    ({ proof }) => (proof.settlementVerified = true),
  ]) {
    const input = archive();
    mutate(input);
    await assert.rejects(verifySettlementArchive(input), String(mutate));
  }
});

test("no signature is requested until inclusion, authorization and replay all pass", async () => {
  const { options, intent, execution, replayPublicKey, receipt } = specimen();
  let signed = 0,
    replayed = 0;
  const issue = {
    ...options,
    intent,
    replayPublicKey,
    replay: () => {
      replayed++;
      return execution;
    },
    sign: () => {
      signed++;
      return new Uint8Array(2420);
    },
  };
  await assert.rejects(
    issueFinalityReceipt({ ...issue, wire: new Uint8Array(217) }),
  );
  assert.equal(replayed, 0);
  await assert.rejects(
    issueFinalityReceipt({
      ...issue,
      replay: () => ({ ...execution, err: 1 }),
    }),
  );
  await assert.rejects(
    issueFinalityReceipt({ ...issue, intent: { ...intent, lamports: "1" } }),
  );
  await assert.rejects(verifyFinalizedTransfer({ ...issue, receipt }));
  assert.equal(signed, 0);
  await assert.rejects(issueFinalityReceipt(issue));
  assert.equal(signed, 1);
});

test("CLI accepts the LiteSVM transfer archive, labels the demo and withholds private fields on failure", (t) => {
  const dir = temporary(t);
  const cli = fileURLToPath(
    new URL("../cli/verify-settlement.mjs", import.meta.url),
  );
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      timeout: 10000,
    });
  const demo = run("--demo");
  assert.equal(demo.status, 0, demo.stderr);
  const result = JSON.parse(demo.stdout);
  assert.equal(result.demoOnly, true);
  assert.equal(result.paymentCredited, false);
  const expected = read("expected");
  assert.ok(!demo.stdout.includes(expected.intent.sender));
  const path = join(dir, "copy.json");
  const args = [
    "--trust",
    join(archiveDir, "trust.json"),
    "--expected",
    path,
    "--proof",
    join(archiveDir, "proof.json"),
  ];
  writeFileSync(path, JSON.stringify(expected));
  const offline = run(...args);
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).source, "caller-supplied");
  expected.intent.lamports = "1";
  writeFileSync(path, JSON.stringify(expected));
  const failed = run(...args);
  assert.equal(failed.status, 1);
  assert.equal(failed.stdout, "");
  assert.ok(!failed.stderr.includes(expected.intent.recipient));
  assert.equal(run("--demo", "--proof", path).status, 1);
});
