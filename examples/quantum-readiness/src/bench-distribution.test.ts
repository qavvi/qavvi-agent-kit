import { expect, test } from "bun:test";
import {
  checkUnits,
  distribution,
  workerSizes,
  type SampleSummary,
} from "./bench-distribution";

function batch(...values: number[]): SampleSummary {
  return {
    samples: Uint32Array.from(values),
    min: Math.min(...values),
    max: Math.max(...values),
    count: values.length,
    sum: values.reduce((a, b) => a + b, 0),
  };
}

test("partial workers contribute only actual samples, including ties", () => {
  const a = batch(40, 10, 20, 10);
  const b = batch(70);
  expect(distribution([a, b], 10, 20)).toEqual({
    count: 5,
    min: 10,
    max: 70,
    mean: 30,
    median: 20,
    p95: 70,
    personalScore: 20,
    belowPersonalScore: 2,
  });
  expect([...a.samples]).toEqual([40, 10, 20, 10]);
});

test("even median averages the middle pair and p95 uses nearest rank", () => {
  const low = batch(5, 2, 4, 9, 7, 1, 10, 8, 3, 6);
  const high = batch(13, 16, 12, 11, 17, 20, 14, 19, 18, 15);
  expect(distribution([high, low], 20, 1)).toMatchObject({
    median: 10.5,
    p95: 19,
    mean: 10.5,
    belowPersonalScore: 0,
  });
});

test("a single trial with no leaderboard baseline never implies zero wins", () => {
  expect(distribution([batch(167059)], 1)).toMatchObject({
    median: 167059,
    p95: 167059,
    personalScore: null,
    belowPersonalScore: null,
  });
});

test("rejects malformed units before typed array conversion", () => {
  for (const invalid of [NaN, Infinity, 1.5, 0, -1, 1_400_001, 2 ** 32 + 1]) {
    expect(() => checkUnits(invalid)).toThrow();
    expect(() => workerSizes(1, 1, invalid)).toThrow();
  }
  expect(() => distribution([batch(1, 0)], 2)).toThrow();
  expect(() => distribution([batch(1_400_001)], 1)).toThrow();
});

test("worker budgets are bounded and preserve uneven workloads", () => {
  expect(workerSizes(7, 3)).toEqual([3, 2, 2]);
  expect(() => workerSizes(4, 5)).toThrow();
  expect(() => workerSizes(400_001, 4)).toThrow();
  expect(() => distribution([], 1)).toThrow();
  expect(() => distribution([batch()], 1)).toThrow();
  expect(() => distribution([batch(3), batch(1, 2)], 3)).toThrow();
});

test("mismatched worker totals and extrema cannot skew the distribution", () => {
  const valid = batch(1, 2, 3);
  for (const bad of [
    { count: 2 },
    { sum: 5 },
    { min: 2 },
    { max: 2 },
    { samples: [1, 2, 3] as unknown as Uint32Array },
  ]) {
    expect(() => distribution([{ ...valid, ...bad }], 3)).toThrow();
  }
});

test("maximum batch remains exact above a 32-bit cumulative cost", () => {
  const large = {
    count: 100_000,
    samples: new Uint32Array(100_000).fill(1_400_000),
    sum: 140_000_000_000,
    min: 1_400_000,
    max: 1_400_000,
  };
  expect(distribution([large, large, large, large], 400_000)).toMatchObject({
    count: 400_000,
    median: 1_400_000,
    p95: 1_400_000,
    mean: 1_400_000,
  });
});
