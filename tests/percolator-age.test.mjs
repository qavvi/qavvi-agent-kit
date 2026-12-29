import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ageBounds } from "../examples/solana/percolator/age.mjs";

// Enumerate the timing inequalities only, not the adapter or on-chain execution.
// Pick the decision slot far enough out that slot zero never clips a maximum.
function enumerate(stale, feed) {
  const now = 20;
  const ages = { live: 0, hybrid: 0, moved: 0, quote: 0 };
  for (let push = 0; push <= now; push++) {
    if (now - push > stale) continue;
    for (let read = 0; read <= push; read++) {
      if (push - read > stale) continue;
      ages.moved = Math.max(ages.moved, now - read);
      for (let published = 0; published <= read; published++) {
        if (read - published > feed) continue;
        ages.hybrid = Math.max(ages.hybrid, now - published);
        if (read === push) ages.live = Math.max(ages.live, now - published);
      }
      // The ratio's quote must be live at push even if its base is frozen.
      for (let quote = 0; quote <= push; quote++) {
        if (push - quote <= feed) ages.quote = Math.max(ages.quote, now - quote);
      }
    }
  }
  return ages;
}

test("slot schedules attain the live, after-hours and ratio boundaries", () => {
  for (let s = 1; s <= 4; s++) {
    for (let f = 1; f <= 3; f++) {
      const ages = enumerate(s, f);
      const result = ageBounds(String(s), String(f), String(ages.live));
      assert.equal(result.scope, "conditional");
      assert.equal(result.liveBaseSlots, String(ages.live));
      assert.equal(result.hybridBaseSlots, String(ages.hybrid));
      assert.equal(result.hybridMovedAtSlots, String(ages.moved));
      assert.equal(result.ratioQuoteSlots, String(ages.quote));
      assert.equal(result.liveFitsBudget, true);
      assert.equal(result.hybridFitsBudget, false);
      const check = (n) => ageBounds(String(s), String(f), String(n));
      assert.equal(check(ages.live - 1).liveFitsBudget, false);
      assert.equal(check(ages.hybrid - 1).hybridFitsBudget, false);
      assert.equal(check(ages.hybrid).hybridFitsBudget, true);
    }
  }
});

test("inverse budgets match the largest fitting arithmetic window, including zero", () => {
  for (let f = 1; f <= 3; f++) {
    const trials = Array.from({ length: 9 }, (_, s) => enumerate(s, f));
    for (let budget = 0; budget <= 8; budget++) {
      const result = ageBounds("1", String(f), String(budget));
      for (const mode of ["live", "hybrid"]) {
        const last = trials.findLastIndex((ages) => ages[mode] <= budget);
        assert.equal(result[mode + "MaxStalenessSlots"], last < 0 ? null : String(last));
      }
    }
  }
});

test("Pyth's signed age at read stays separate from subsequent elapsed slots", () => {
  const { pyth } = ageBounds("20", "7", "47");
  assert.equal(pyth.minAgeAtReadSeconds, "-30");
  assert.equal(pyth.maxAgeAtReadSeconds, "7");
  assert.equal(pyth.liveElapsedSlots, "20");
  assert.equal(pyth.hybridElapsedSlots, "40");
  assert.equal(pyth.currentAgeSeconds, null);
});

test("derived bounds are exact beyond u64 and noncanonical inputs fail", () => {
  const max = "18446744073709551615";
  const report = ageBounds(max, max, max);
  assert.equal(report.liveBaseSlots, "36893488147419103230");
  assert.equal(report.hybridBaseSlots, "55340232221128654845");
  assert.equal(report.hybridFitsBudget, false);
  assert.equal(ageBounds("1", "2", max).hybridMaxStalenessSlots, "9223372036854775806");
  for (const value of [0, 1n, null, undefined, "", "-0", "+1", "01", " 1", "1\n",
    "0.5", "1e2", "18446744073709551616"]) {
    for (let i = 0; i < 3; i++) {
      const args = ["1", "2", "3"];
      args[i] = value;
      assert.throws(() => ageBounds(...args));
    }
  }
});

test("age CLI returns a JSON report for an impossible budget and rejects invalid input", () => {
  const cli = fileURLToPath(new URL("../examples/solana/percolator/age.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], {
    encoding: "utf8", timeout: 10_000,
  });
  const result = run("15", "10", "9");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ageBounds("15", "10", "9"));
  for (const args of [["1", "2"], ["1", "2", "3", "4"], ["1", "sentinel", "3"]]) {
    const bad = run(...args);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, "");
    assert.doesNotMatch(bad.stderr, /sentinel/);
  }
});
