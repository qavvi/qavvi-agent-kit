import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  verifyConsensusTransaction,
  verifyFinalizedTransfer,
} from "../src/capsules/finality.js";
import { bootstrapFinality } from "../src/capsules/finality-bootstrap.js";
import { fileURLToPath } from "node:url";

const example = (name) =>
  fileURLToPath(
    new URL("../examples/solana/consensus-demo/" + name, import.meta.url),
  );
const json = (name) => JSON.parse(readFileSync(example(name + ".json")));
const original = () => ({
  trust: json("trust"),
  target: json("target"),
  wire: readFileSync(example("signed.bin")),
  proof: json("proof"),
});
const cli = (...args) =>
  spawnSync(
    process.execPath,
    [
      fileURLToPath(new URL("../cli/verify-consensus.mjs", import.meta.url)),
      ...args,
    ],
    { encoding: "utf8" },
  );
const native =
  Number(process.versions.node.split(".")[0]) > 24 ||
  /^24\.(?:8|9|\d\d)\./.test(process.versions.node);

test("replay pins, v2 signature, two parent commitments and inclusion verify offline", async (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("No network"));
  const { proof, target, wire, trust } = original();
  const replay = readFileSync(example("replay.json"));
  const pin = createHash("sha256").update(replay).digest("hex");
  const boot = bootstrapFinality(replay, pin);
  assert.deepEqual(boot.trust, trust);
  const r = await verifyConsensusTransaction({
    trust: boot.trust,
    proof,
    target,
    wire,
  });
  assert.equal(r.kind, "ancestor");
  assert.equal(r.epochsCovered, "3");
  assert.equal(r.parentLinks, 2);
  assert.equal(r.location.slot, "1200");
  assert.equal(r.certificate.slot, "1204");
  assert.equal(r.certificate.current.signed, "61");
  assert.equal(r.certificate.next.signed, "68");
  assert.equal(r.feePayerScheme, "ML-DSA-44");
  assert.equal(
    r.transactionDigest,
    createHash("sha256").update(wire).digest("hex"),
  );
  assert.equal(r.network, "synthetic-example");
  assert.ok(
    r.consensusVerifiedUnderPins &&
      r.signaturesVerified &&
      r.transactionInclusionVerified,
  );
  for (const key of [
    "rpcUsed",
    "networkActivationVerified",
    "executionVerified",
    "settlementVerified",
    "trustSourceVerified",
  ])
    assert.equal(r[key], false);
});
test("the exact transaction can also be directly certified independently of its execution", async () => {
  const folder = new URL(
    "../examples/solana/settlement-demo/",
    import.meta.url,
  );
  const read = (n) => JSON.parse(readFileSync(new URL(n + ".json", folder)));
  const { target, wire } = read("expected");
  const { bundle, inclusion } = read("proof");
  const r = await verifyConsensusTransaction({
    trust: read("trust"),
    target,
    wire: Buffer.from(wire, "base64"),
    proof: { bundle, inclusion },
  });
  assert.equal(r.kind, "direct");
  assert.equal(r.parentLinks, 0);
  assert.equal(r.feePayerScheme, "Ed25519");
  assert.equal(r.settlementVerified, false);
});
test("consensus cannot be inferred from RPC status, forged evidence, a missing epoch, or a different payment", async () => {
  const replacement = JSON.parse(
    readFileSync(
      new URL("../benchmarks/readiness-transfer.json", import.meta.url),
    ),
  );
  for (const alter of [
    (o) => (o.proof = replacement),
    (o) => (o.proof.trust = o.trust),
    (o) => (o.proof.finalized = true),
    (o) => o.proof.bundle.proofs.pop(),
    (o) => o.proof.bundle.proofs[1].chunks.splice(0, 3),
    (o) => o.proof.inclusion.dataShreds.splice(2, 1),
    (o) => (o.trust.epochDigests[1] = "0".repeat(64)),
    (o) => (o.target.slot = "1201"),
    (o) => (o.proof.descendant.blockId = o.target.blockId),
    (o) => o.proof.links.pop(),
    (o) => (o.proof.links[0].parentSlot = "1201"),
    (o) => o.proof.links[1].fecRoots.reverse(),
    (o) => (o.wire[3000] ^= 1),
    (o) => (o.wire = Buffer.from(replacement.transaction[0], "base64")),
  ]) {
    const o = original();
    alter(o);
    await assert.rejects(verifyConsensusTransaction(o), String(alter));
  }
});
test("no stale report can be promoted as consensus evidence or accepted as replay", async () => {
  const o = original();
  const r = await verifyConsensusTransaction(o);
  await assert.rejects(verifyConsensusTransaction({ ...o, proof: r }));
  let calls = 0;
  await assert.rejects(
    verifyFinalizedTransfer({
      ...o,
      ...o.proof,
      replay() {
        calls++;
        return r;
      },
      intent: {},
    }),
  );
  assert.equal(calls, 0);
});
test("CLI requires both engines, labels synthetic evidence, enforces genesis policy and refuses incomplete inputs", () => {
  const args = [
    "--trust",
    example("trust.json"),
    "--target",
    example("target.json"),
    "--wire",
    example("signed.bin"),
    "--proof",
    example("proof.json"),
  ];
  for (const a of [args, ["--demo"]]) {
    const res = cli(...a);
    if (!native) {
      assert.equal(res.status, 2);
      assert.equal(res.stdout, "");
      continue;
    }
    assert.equal(res.status, 0, res.stderr);
    const result = JSON.parse(res.stdout);
    assert.equal(result.verified.network, "synthetic-example");
    assert.equal(result.certificateAudit.agreement, true);
    assert.equal(result.certificateAudit.trace[1].missingEpoch, "11");
  }
  for (const a of [
    [...args, "--expect-genesis", json("trust").genesisHash],
    args.slice(0, -2),
    ["--demo", "--trust", "any"],
    [...args, "--rpc"],
  ]) {
    const res = cli(...a);
    assert.notEqual(res.status, 0);
    assert.equal(res.stdout, "");
  }
});
