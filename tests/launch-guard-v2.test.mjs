import { test } from "node:test";
import assert from "node:assert/strict";
import { rehearseLaunchGuard } from "../cli/launch-guard.mjs";
import {
  guardedSaleV2Challenge,
  assembleGuardedSaleV2,
  verifyGuardedSaleV2,
} from "../src/launch-guard-sdk.mjs";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";

for (const extended of [false, true]) {
  const {
    policy,
    condition,
    typedTerms: terms,
    keys,
    signatures,
    typed,
    report,
  } = rehearseLaunchGuard(extended);
  test(
    report.token +
      " verifies both typed approval contexts and actual serialized size",
    () => {
      const info = inspectReadiness(typed);
      assert.equal(report.executionVerified, false);
      assert.equal(report.measurements.length, 11);
      assert.deepEqual(
        report.measurements.map((m) => m.bytes),
        [422, 1103, 815, 300, 340, 1103, 1103, 1103, 322, 430, 343],
      );
      assert.ok(
        report.measurements.every(
          (m) => m.signaturesVerified && m.freeBytes >= 0,
        ),
      );
      assert.equal(report.legacySale.bytes, 565);
      assert.equal(report.typedSale.projected, typed.length);
      assert.equal(typed.length, 7920);
      assert.equal(info.mlDsa44, 2);
      assert.equal(info.ed25519, 0);
      assert.equal(info.feePayer, terms.buyer);
      assert.equal(info.signers[1].address, terms.seller);
      assert.deepEqual(
        info.instructions.map((ix) => ix.dataBytes),
        [35, 12, 10],
      );
      assert.deepEqual(info.instructions[0].accountIndices.slice(3, 5), [0, 1]);
      assert.equal(info.projection.remainingBytes, 272);
      assert.ok(verifyGuardedSaleV2(policy, condition, terms, keys, typed));
    },
  );
  test(
    report.token +
      " rejects edited terms, key substitution, signature swaps and trailing bytes",
    () => {
      const check = (wire) =>
        verifyGuardedSaleV2(policy, condition, terms, keys, wire);
      const challenge = guardedSaleV2Challenge(policy, condition, terms, keys);
      assert.notDeepEqual(challenge.buyerContext, challenge.sellerContext);
      assert.throws(() =>
        guardedSaleV2Challenge(policy, condition, terms, {
          ...keys,
          seller: keys.buyer,
        }),
      );
      assert.throws(() =>
        assembleGuardedSaleV2(policy, condition, terms, keys, {
          buyer: signatures.seller,
          seller: signatures.buyer,
        }),
      );
      assert.throws(() =>
        verifyGuardedSaleV2(
          policy,
          { ...condition, requireNoPending: false },
          terms,
          keys,
          typed,
        ),
      );
      assert.throws(() =>
        verifyGuardedSaleV2(
          policy,
          condition,
          { ...terms, lamports: "1" },
          keys,
          typed,
        ),
      );
      for (const i of [
        0,
        1,
        6,
        240,
        451,
        452,
        453,
        454,
        1980,
        4186,
        typed.length - 1,
      ]) {
        const changed = typed.slice();
        changed[i] ^= 1;
        assert.throws(() => check(changed));
      }
      assert.throws(() => check(typed.slice(0, -1)));
      assert.throws(() => check(Buffer.concat([typed, Buffer.of(0)])));
    },
  );
}
