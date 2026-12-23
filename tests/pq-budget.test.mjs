import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareQuantumBudgets as compare,
  planQuantumBudget as plan,
} from "../src/capsules/pq-budget.js";

test("plan uses peak consumption and rounds headroom up without mutating the batch", () => {
  const samples = Object.freeze([167059, 167950, 167951, 167045]);
  const result = plan(samples);
  assert.deepEqual(result, {
    count: 4,
    min: 167045,
    median: 167504.5,
    p95: 167951,
    max: 167951,
    mean: 167501.25,
    headroomBps: 1000,
    maxUnits: 1_400_000,
    minSamples: 1,
    requiredUnits: 184747,
    recommendedLimit: 184747,
    passes: true,
    violations: [],
  });
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
  assert.equal(plan([167059]).requiredUnits, 183765);
  assert.equal(plan([1], { headroomBps: 1 }).requiredUnits, 2);
  assert.equal(plan([10_000], { headroomBps: 1 }).requiredUnits, 10_001);
});

test("nearest-rank p95 leaves the maximum visible even when outside the percentile", () => {
  const twenty = [...Array(19).fill(100), 1_400_000];
  const result = plan(twenty);
  assert.equal(result.p95, 100);
  assert.equal(result.requiredUnits, 1_540_000);
  assert.equal(result.recommendedLimit, null);
  assert.equal(result.passes, false);
  assert.equal(plan(twenty.slice(1)).p95, 1_400_000);
  assert.equal(plan([101, 102, 12]).median, 101);
});

test("a volume or limit violation withholds the recommendation and keeps the full requirement", () => {
  const options = Object.freeze({ minSamples: 2, maxUnits: 110 });
  assert.equal(plan([100, 100], options).recommendedLimit, 110);
  const insufficient = plan([100], options);
  assert.equal(insufficient.passes, false);
  assert.equal(insufficient.recommendedLimit, null);
  const both = plan([101], options);
  assert.equal(both.requiredUnits, 112);
  assert.equal(both.recommendedLimit, null);
  assert.equal(both.violations.length, 2);
  const max = plan([1_400_000], { headroomBps: 10_000 });
  assert.equal(max.requiredUnits, 2_800_000);
  assert.equal(max.recommendedLimit, null);
});

test("400,000 samples at the transaction limit preserve exact totals", () => {
  const result = plan(Array(400_000).fill(1_400_000), {
    minSamples: 400_000,
    headroomBps: 0,
  });
  assert.equal(result.mean, 1_400_000);
  assert.equal(result.p95, 1_400_000);
  assert.equal(result.median, 1_400_000);
  assert.equal(result.recommendedLimit, 1_400_000);
});

test("comparison detects median and p95 regressions independently", () => {
  const baseline = [100, 100, 150];
  const better = compare(baseline, [95, 100]);
  assert.equal(better.passes, true);
  assert.equal(better.medianDelta, -2.5);
  assert.equal(better.p95Delta, -50);
  assert.equal(better.maxRegressionBps, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(better)), better);
  const median = compare(baseline, [100, 101, 150]);
  assert.equal(median.passes, false);
  assert.equal(median.violations.length, 1);
  assert.match(median.violations[0], /median/);
  const tail = compare(baseline, [100, 100, 151]);
  assert.equal(tail.passes, false);
  assert.equal(tail.violations.length, 1);
  assert.match(tail.violations[0], /p95/);
});

test("exact tolerance passes and even a half-CU excess fails", () => {
  const policy = { maxRegressionBps: 1 };
  const base = [5_000, 15_000];
  assert.equal(compare(base, [5_002, 15_000], policy).passes, true);
  assert.equal(compare(base, [5_003, 15_000], policy).passes, false);
  assert.equal(compare([10_000], [10_001], policy).passes, true);
  assert.equal(compare([9_999], [10_000], policy).passes, false);
  assert.equal(compare([1], [2], { maxRegressionBps: 10_000 }).passes, true);
});

test("both sample sets must pass their budget and sample gates", () => {
  const poor = compare([9], [9], { minSamples: 2 });
  assert.equal(poor.passes, false);
  assert.equal(poor.violations.length, 2);
  assert.equal(poor.baseline.recommendedLimit, null);
  assert.equal(poor.current.recommendedLimit, null);
  const smaller = compare([120], [90], { maxUnits: 100 });
  assert.equal(smaller.current.passes, true);
  assert.equal(smaller.baseline.passes, false);
  assert.equal(smaller.passes, false);
});

test("invalid, sparse, inherited and accessor samples are rejected before conversion", () => {
  const badValues = [
    0,
    -1,
    1.5,
    1_400_001,
    NaN,
    Infinity,
    null,
    undefined,
    true,
    "1",
    3n,
    {},
    [],
  ];
  for (const value of badValues) {
    assert.throws(() => plan([value]));
    assert.throws(() => compare([1], [value]));
    assert.throws(() => compare([value], [1]));
  }
  let accessed = false;
  const getter = Object.defineProperty([5], "0", {
    get() {
      accessed = true;
      return 5;
    },
  });
  for (const batch of [
    null,
    {},
    [],
    true,
    "7",
    new Uint32Array([1]),
    Array(3),
    Array(400_001),
    [1, , 2],
    getter,
    Object.assign([1], { extra: 9 }),
    Object.setPrototypeOf(Array(1), [1]),
  ])
    assert.throws(() => plan(batch));
  assert.equal(accessed, false);
});

test("reject invalid or unrecognized policies without invoking option getters", () => {
  let accessed = false;
  for (const options of [
    null,
    [],
    false,
    1,
    "10",
    { maxUnit: 1 },
    { [Symbol()]: 2 },
    Object.create({ minSamples: 2 }),
    Object.defineProperty({}, "maxUnits", { value: 10 }),
    {
      get maxUnits() {
        accessed = true;
        return 1;
      },
    },
    { headroomBps: 10_001 },
    { maxUnits: 1_400_001 },
    { minSamples: 400_001 },
    { maxUnits: 0 },
    { minSamples: 0 },
  ]) {
    assert.throws(() => plan([1], options));
    assert.throws(() => compare([1], [1], options));
  }
  assert.throws(() => plan([1], { maxRegressionBps: 0 }));
  assert.throws(() => compare([1], [1], { maxRegressionBps: 10_001 }));
  for (const name of [
    "headroomBps",
    "maxUnits",
    "minSamples",
    "maxRegressionBps",
  ]) {
    for (const value of [null, undefined, -0, -1, NaN, Infinity, "0", 0.5, 2n])
      assert.throws(() => compare([1], [1], { [name]: value }));
  }
  assert.equal(accessed, false);
});
