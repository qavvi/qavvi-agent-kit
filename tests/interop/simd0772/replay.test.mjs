import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { replayPeerCases } from "../../fixtures/simd0772/peer/replay.mjs";
import { compare, expected, registryInput, vectors } from "./replay.mjs";

const recording = JSON.parse(readFileSync(new URL("./registry-observed.json", import.meta.url)));

test("the two slot 1199 controls differ only in B's next key", () => {
  const [late, rotated, stable] = structuredClone(vectors.cases);
  assert.deepEqual(late.steps, [{ vote: 10 }, { vote: 12 }, { vote: 11 }]);
  assert.deepEqual(rotated.steps, [{ vote: 11 }]);
  assert.deepEqual(rotated.records, { 11: late.records[11], 12: late.records[12] });
  const row = stable.records[12].find(([alias]) => alias === "B");
  assert.equal(row[1], "B0");
  row[1] = "B1";
  assert.deepEqual({ ...stable, name: rotated.name }, rotated);
  assert.deepEqual(replayPeerCases(vectors), expected);
});

test("the registry receives all recorded packets and keys without answers", () => {
  const input = registryInput(vectors);
  for (const { steps } of input.cases) {
    for (const step of steps) assert.deepEqual(Object.keys(step), ["vote"]);
  }
  for (const [epoch, { datagrams }] of Object.entries(vectors.votes)) {
    const original = datagrams.map(s => Buffer.from(s, "base64"));
    assert.deepEqual(input.votes[epoch].datagrams.map(s => Buffer.from(s, "hex")), original);
  }
  for (const [alias, key] of Object.entries(vectors.publicKeys)) {
    assert.deepEqual(Buffer.from(input.publicKeys[alias], "hex"), Buffer.from(key, "base64"));
  }
});

test("the registry recording disagrees only on the two rotated historical proofs", () => {
  const fields = ["current", "next", "direct", "lastSlot", "gap"];
  assert.deepEqual(compare(recording).map(({ name, step, field }) => [name, step, field]), [
    ...fields.map(field => ["late-proof-across-rotation", 3, field]),
    ...fields.slice(0, 4).map(field => ["historical-key-only", 1, field]),
  ]);
  const changed = structuredClone(recording);
  changed.cases[2].steps[0].next[1]++;
  assert.equal(compare(changed).length, 10);
  changed.cases[0].steps.pop();
  assert.throws(() => compare(changed), assert.AssertionError);
});
