import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeEach, test } from "node:test";
import {
  assessReadiness,
  signedBytesFromRecord,
} from "qavvi-agent-kit/solana/readiness";

const load = (file) =>
  JSON.parse(readFileSync(new URL("../" + file, import.meta.url), "utf8"));
const fixture = load("tests/interop/solana-kit/fixtures/mixed.json").find(
  (row) => row.name === "original",
);
const mixed = Buffer.from(fixture.wireBase64, "base64");
const legacy = signedBytesFromRecord(
  load("examples/solana/edgenet-ml-dsa-swap.json").setup,
);
const ml = "ML-DSA-44";
const ed = "Ed25519";

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected RPC request"));
});

test("the Pay Kit fixture matches the Action's payer, staged and full migration checks", () => {
  assert.equal(
    createHash("sha256").update(mixed).digest("hex"),
    "d246626477b5a76ecb022f4fd61a63c4438fcc7ff09a6ec8afbfa45c15296347",
  );
  const original = assessReadiness(mixed);
  assert.deepEqual(original.policy, { minFreeBytes: 0, requireMlDsa44: false });
  assert.equal(Object.hasOwn(original, "signerPlan"), false);
  const plan = [ml, ed];
  const result = assessReadiness(mixed, {
    minFreeBytes: 528,
    requireMlDsa44Payer: true,
    signerPlan: plan,
  });
  plan[1] = ml;
  assert.deepEqual(result.policy.signerPlan, [ml, ed]);
  assert.equal(result.policy.requireMlDsa44Payer, true);
  assert.equal(result.passesPolicy, true);
  assert.deepEqual(result.inspection, original.inspection);
  assert.equal(result.inspection.projection.wireBytes, 7664);
  assert.equal(result.inspection.projection.remainingBytes, 528);
  assert.deepEqual(result.signerPlan, {
    feePayerScheme: ml,
    mlDsa44: 1,
    ed25519: 1,
    projection: {
      messageBytes: 196,
      signerBytes: 3799,
      wireBytes: 3995,
      limitBytes: 8192,
      remainingBytes: 4197,
      fitsSizeLimit: true,
      mlDsa44: 1,
      ed25519: 1,
    },
  });
  const tight = assessReadiness(mixed, {
    signerPlan: [ml, ed],
    minFreeBytes: 529,
  });
  assert.equal(tight.passesPolicy, false);
  assert.deepEqual(tight.issues, ["insufficient-room"]);
  const upgrade = assessReadiness(mixed, {
    requireMlDsa44: true,
    signerPlan: [ml, ml],
  });
  assert.equal(upgrade.signerPlan.projection.wireBytes, 7664);
  assert.deepEqual(upgrade.issues, ["ed25519-present"]);
});

test("payer policy checks the signed payer even when a plan upgrades it", () => {
  for (const signerPlan of [[ml, ed], [ed, ml]]) {
    const result = assessReadiness(legacy, {
      requireMlDsa44Payer: true,
      signerPlan,
    });
    assert.equal(result.inspection.feePayerScheme, ed);
    assert.equal(result.signerPlan.feePayerScheme, signerPlan[0]);
    assert.equal(result.inspection.messageBytes, 498);
    assert.equal(result.signerPlan.projection.messageBytes, 519);
    assert.equal(result.signerPlan.projection.wireBytes, 4318);
    assert.deepEqual(result.issues, ["payer-not-ml"]);
    assert.equal(result.passesPolicy, false);
  }
  const both = assessReadiness(legacy, {
    requireMlDsa44: true,
    requireMlDsa44Payer: true,
    minFreeBytes: 206,
  });
  assert.deepEqual(both.issues, ["insufficient-room", "ed25519-present"]);
});

test("v0 and v1 use the projected message length and preserve the original envelope", () => {
  for (const [path, expected] of [
    ["examples/solana/public-payment/transaction.json", 229],
    ["examples/quantum-readiness/evidence/rpc/06-swap.json", 1580],
  ]) {
    const wire = signedBytesFromRecord(load(path));
    const result = assessReadiness(wire, { signerPlan: [ed] });
    assert.equal(result.signerPlan.projection.wireBytes, expected);
    assert.equal(result.inspection.feePayerScheme, ed);
    assert.equal(result.passesPolicy, true);
  }
});

test("plans require one explicit scheme per signed position and reject downgrades", () => {
  let invoked = false;
  const accessor = Object.defineProperty([ml, ed], 1, {
    get() {
      invoked = true;
      return ed;
    },
  });
  for (const signerPlan of [
    null,
    ml,
    [],
    [ml],
    [ml, ed, ed],
    [ed, ml],
    [ml, "ed25519"],
    [ml, " Ed25519"],
    [ml, ,],
    accessor,
    Object.assign([ml, ed], { extra: true }),
  ]) {
    assert.throws(() => assessReadiness(mixed, { signerPlan }), /signer plan/i);
  }
  assert.equal(invoked, false);
  for (const requireMlDsa44Payer of [1, null, "false"])
    assert.throws(() => assessReadiness(mixed, { requireMlDsa44Payer }));
  const damaged = Buffer.from(mixed);
  damaged[damaged.length - 1] ^= 1;
  assert.throws(() => assessReadiness(damaged, { signerPlan: [ml, ml] }));
});
