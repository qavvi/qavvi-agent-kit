import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspectSignerBudget, planSignerBudget } from "qavvi-agent-kit/solana/benchmark";
const wire = (name) => Buffer.from(JSON.parse(readFileSync(
  new URL("../examples/solana/edgenet-ml-dsa-" + name + ".json", import.meta.url)
)).record.transaction[0], "base64");

test("the actual signed Edgenet transfer and exchange fit inside the v2 profile", () => {
  for (const [name, length, headroom, count] of [["transfer", 3898, 4294, 1], ["swap", 7778, 414, 2]]) {
    const bytes = wire(name);
    const result = inspectSignerBudget(bytes);
    assert.equal(result.current.wireBytes, length);
    assert.equal(result.current.remainingBytes, headroom);
    assert.equal(result.current.mlDsa44, count);
    assert.equal(result.current.fitsSizeLimit, true);
    assert.deepEqual(result.current, result.allMlDsa44AtSameMessageSize);
    assert.equal(result.feePayerScheme, "ML-DSA-44");
    assert.equal(result.signaturesVerified, true);
    bytes[bytes.length - 100] ^= 1;
    assert.throws(() => inspectSignerBudget(bytes));
  }
});
test("exact v2 byte limits, mixed signers, and impossible inputs", () => {
  assert.equal(planSignerBudget({messageBytes:724,mlDsa44:2}).remainingBytes, 0);
  assert.equal(planSignerBudget({messageBytes:725,mlDsa44:2}).fitsSizeLimit, false);
  assert.equal(planSignerBudget({messageBytes:310,mlDsa44:1,ed25519:1}).wireBytes, 4109);
  assert.equal(planSignerBudget({messageBytes:310,mlDsa44:3}).remainingBytes, -3320);
  for (const mlDsa44 of [0,-1,0.5,13,Infinity,"1"]) {
    assert.throws(() => planSignerBudget({ messageBytes:164, mlDsa44 }));
  }
  assert.throws(() => planSignerBudget({messageBytes:164,mlDsa44:1,ed25519:12}));
  assert.throws(() => planSignerBudget({messageBytes:0,mlDsa44:1}));
});
