import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  SIMD_0772,
  verifyFinalityBundle,
} from "qavvi-agent-kit/solana/finality";

const fixture = (name) =>
  fileURLToPath(
    new URL(
      "../examples/solana/finality-demo/" + name + ".json",
      import.meta.url,
    ),
  );
const read = (name) => JSON.parse(readFileSync(fixture(name), "utf8"));
const bundle = read("bundle");
const trust = read("trust");
const target = read("target");

function checkResult(result) {
  assert.equal(result.draft, true);
  assert.equal(result.revision, SIMD_0772.revision);
  assert.equal(result.kind, "direct");
  assert.equal(result.scope, "block-only");
  assert.equal(result.transactionInclusionVerified, false);
  assert.equal(result.blockId, target.blockId);
  assert.equal(result.slot, target.slot);
  assert.equal(result.genesisHash, trust.genesisHash);
  assert.equal(result.certificate.epoch, "12");
  assert.equal(result.certificate.directProofVerified, true);
  assert.equal(result.certificate.current.signed, "61");
  assert.equal(result.certificate.next.signed, "68");
}

test("public bundle API verifies a synthetic target after an out-of-order epoch and key rotation", () => {
  checkResult(verifyFinalityBundle(bundle, trust, target));
  assert.deepEqual(bundle, read("bundle"));
  const shuffled = structuredClone(bundle);
  shuffled.proofs.reverse();
  for (const proof of shuffled.proofs) proof.chunks.reverse();
  for (const record of shuffled.epochs) record.validators.reverse();
  checkResult(verifyFinalityBundle(shuffled, trust, target));
});

test("a bundle cannot supply its own pins or target, change revision or omit required trust", () => {
  const check = (b, t, expected) => () => verifyFinalityBundle(b, t, expected);
  for (const bad of [
    { ...bundle, trust },
    { ...bundle, target },
    { ...bundle, revision: "0".repeat(40) },
    { epochs: bundle.epochs, proofs: bundle.proofs },
  ])
    assert.throws(check(bad, trust, target));
  for (const bad of [
    undefined,
    { ...trust, shredVersion: trust.shredVersion + 1 },
    { ...trust, epochDigests: trust.epochDigests.slice(1) },
    { ...trust, epochDigests: [...trust.epochDigests].reverse() },
  ])
    assert.throws(check(bundle, bad, target));
  for (const bad of [
    undefined,
    { ...target, slot: "1050" },
    { ...target, blockId: bundle.proofs[0].blockId },
  ])
    assert.throws(check(bundle, trust, bad));
});

test("incomplete, corrupted or noncanonical evidence cannot support a block claim", () => {
  for (const edit of [
    (b) => b.epochs.pop(),
    (b) => b.epochs[0].validators.pop(),
    (b) => {
      b.epochs[0].validators[0].stake = "41";
    },
    (b) => {
      b.epochs[0].validators[0].publicKey = "AAAA";
    },
    (b) => {
      b.proofs = [];
    },
    (b) => b.proofs.pop(), // Missing epoch 11, even though the target's own vote set remains.
    (b) => b.proofs.push(b.proofs[0]),
    (b) => b.proofs[0].chunks.pop(),
    (b) => b.proofs[0].chunks.splice(0, 3), // One full vote, insufficient stake.
    (b) => {
      // The decoder must reject nonzero padding bits despite identical bytes.
      const encoded = b.proofs[0].chunks[0];
      const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
      const alternate = alphabet[alphabet.indexOf(encoded.at(-3)) ^ 1];
      const noncanonical = encoded.slice(0, -3) + alternate + "==";
      assert.deepEqual(
        Buffer.from(noncanonical, "base64"),
        Buffer.from(encoded, "base64"),
      );
      b.proofs[0].chunks[0] = noncanonical;
    },
    (b) => {
      b.proofs[0].chunks[0] += "\n";
    },
    (b) => {
      b.proofs[0].chunks[0] = "A".repeat(1544);
    },
    (b) => {
      const bytes = Buffer.from(b.proofs[0].chunks[1], "base64");
      bytes[76] ^= 1;
      b.proofs[0].chunks[1] = bytes.toString("base64");
    },
  ]) {
    const edited = structuredClone(bundle);
    edit(edited);
    assert.throws(
      () => verifyFinalityBundle(edited, trust, target),
      edit.toString(),
    );
  }
});

const cli = fileURLToPath(
  new URL("../cli/verify-finality.mjs", import.meta.url),
);
const guard =
  "data:text/javascript," +
  encodeURIComponent(
    'globalThis.fetch = () => { throw Error("unexpected network access"); };',
  );
function run(args) {
  return spawnSync(process.execPath, ["--import", guard, cli, ...args], {
    cwd: tmpdir(),
    encoding: "utf8",
    timeout: 30000,
  });
}
function explicit(pins = fixture("trust"), proof = fixture("bundle")) {
  return [
    "--trust",
    pins,
    "--proof",
    proof,
    "--slot",
    target.slot,
    "--block-id",
    target.blockId,
  ];
}

test("offline CLI labels its built-in demonstration and user-supplied evidence separately", () => {
  for (const [args, source] of [
    [["--demo"], "synthetic-demo"],
    [explicit(), "caller-supplied"],
  ]) {
    const reply = run(args);
    assert.equal(reply.status, 0, reply.stderr);
    const result = JSON.parse(reply.stdout);
    assert.equal(result.source, source);
    if (source === "synthetic-demo") {
      assert.deepEqual(
        result.trace.map((row) => [
          row.epoch,
          row.missingEpoch,
          row.lastVerifiedSlot,
        ]),
        [
          ["10", null, "1050"],
          ["12", "11", "1050"],
          ["11", null, "1250"],
        ],
      );
    } else assert.equal(result.trace, undefined);
    assert.equal(result.networkActivationVerified, false);
    checkResult(result);
  }
});

test("CLI never substitutes the demo for incomplete, untrusted or malformed input", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-finality-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const malformed = join(dir, "malformed.json");
  const changed = join(dir, "changed.json");
  const sentinel = "never-echo-untrusted-input";
  writeFileSync(malformed, "{" + sentinel);
  writeFileSync(
    changed,
    JSON.stringify({ ...trust, epochDigests: trust.epochDigests.toReversed() }),
  );
  for (const args of [
    [],
    ["--demo", "--proof", fixture("bundle")],
    explicit().slice(2),
    explicit().slice(0, 6),
    explicit(changed),
    explicit(fixture("trust"), malformed),
    explicit(fixture("trust"), join(dir, "missing.json")),
    explicit().with(7, bundle.proofs[0].blockId),
  ]) {
    const reply = run(args);
    assert.equal(reply.status, 1);
    assert.equal(reply.stdout, "");
    assert.ok(reply.stderr.trim());
    assert.equal(reply.stderr.includes(sentinel), false);
  }
});
