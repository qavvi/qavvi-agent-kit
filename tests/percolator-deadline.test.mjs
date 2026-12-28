import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { conservativeRatioBound, ratioDeadline } from "../examples/solana/percolator/deadline.mjs";

const pair = {
  maxStalenessSlots: "100", budgetSlots: "150", basePublication: "1000",
  quotePublication: "1105", lastCrank: "1105", now: "1105",
};

test("a later crank or quote cannot refresh the same base publication", () => {
  assert.deepEqual(ratioDeadline(pair), {
    coreThrough: "1205", baseThrough: "1150", quoteThrough: "1255",
    validThrough: "1150", remainingSlots: "45", expired: false,
  });
  for (const [lastCrank, quotePublication] of [["1104", "1104"], ["1105", "1104"]]) {
    const check = ratioDeadline({ ...pair, lastCrank, quotePublication });
    assert.equal(check.validThrough, "1150");
  }
  const boundary = ratioDeadline({ ...pair, now: "1150" });
  const next = ratioDeadline({ ...pair, now: "1151" });
  assert.equal(boundary.remainingSlots, "0");
  assert.equal(boundary.expired, false);
  assert.equal(next.remainingSlots, "0");
  assert.equal(next.expired, true);
});

test("same Core clock, opposite age decisions, exactly 55 slots between cutoffs", () => {
  const gap = [];
  for (let slot = 1105; slot <= 1206; slot++) {
    const now = String(slot);
    const oldBase = ratioDeadline({ ...pair, now });
    const freshBase = ratioDeadline({ ...pair, now, basePublication: "1105" });
    assert.equal(oldBase.coreThrough, freshBase.coreThrough);
    assert.equal(freshBase.expired, slot > 1205);
    if (oldBase.expired && !freshBase.expired) gap.push(slot);
    // Complementary age conditions for a hypothetical shared cutoff.
    const windDownAgeReached = slot > Number(oldBase.validThrough);
    assert.equal(oldBase.expired, windDownAgeReached);
  }
  assert.deepEqual(gap, Array.from({ length: 55 }, (_, i) => 1151 + i));
});

test("an older quote or the crank can independently set the deadline", () => {
  const olderQuote = ratioDeadline({ ...pair, basePublication: "1105", quotePublication: "1100", budgetSlots: "4" });
  assert.equal(olderQuote.validThrough, "1104");
  assert.equal(olderQuote.expired, true);
  const fresh = ratioDeadline({ ...pair, basePublication: "1105" });
  assert.equal(fresh.validThrough, "1205");
  assert.equal(fresh.remainingSlots, "100");
});

test("deadline matches all three elapsed checks across small schedules", () => {
  for (let base = 0; base <= 3; base++)
    for (let quote = 0; quote <= 3; quote++)
      for (let s = 0; s <= 3; s++)
        for (let b = 0; b <= 4; b++)
          for (let now = 3; now <= 7; now++) {
            const check = ratioDeadline({
              maxStalenessSlots: String(s), budgetSlots: String(b),
              basePublication: String(base), quotePublication: String(quote),
              lastCrank: "3", now: String(now),
            });
            assert.equal(check.expired, now - 3 > s || now - base > b || now - quote > b);
          }
});

test("slot arithmetic saturates at uint64 and rejects missing or future observations", () => {
  const max = "18446744073709551615";
  const near = "18446744073709551614";
  const upper = ratioDeadline({
    ...pair, basePublication: near, quotePublication: near, lastCrank: near, now: near,
  });
  assert.deepEqual(upper, {
    coreThrough: max, baseThrough: max, quoteThrough: max,
    validThrough: max, remainingSlots: "1", expired: false,
  });
  for (const key of Object.keys(pair)) {
    for (const value of [undefined, 0, null, "01", "-1", "1.5", "18446744073709551616"])
      assert.throws(() => ratioDeadline({ ...pair, [key]: value }));
  }
  for (const key of ["basePublication", "quotePublication"])
    assert.throws(() => ratioDeadline({ ...pair, now: "1110", [key]: "1106" }));
  assert.throws(() => ratioDeadline({ ...pair, lastCrank: "1106" }));
});

test("a bound from the average cannot give any admissible publication extra time", () => {
  const input = {
    movedAt: "1005", maxFeedAgeSlots: "5", maxStalenessSlots: "100",
    budgetSlots: "150", lastCrank: "1105", quotePublication: "1105", now: "1151",
  };
  assert.deepEqual(conservativeRatioBound(input), {
    earliestBasePublication: "1000", certifiedThrough: "1150", withinAgeBound: false,
  });
  for (let publication = 1000; publication <= 1005; publication++) {
    const exact = ratioDeadline({ ...pair, basePublication: String(publication), now: "1151" });
    assert.ok(BigInt(conservativeRatioBound(input).certifiedThrough) <= BigInt(exact.validThrough));
    assert.equal(exact.expired, publication === 1000);
  }
  assert.equal(conservativeRatioBound({ ...input, now: "1150" }).withinAgeBound, true);
  for (const movedAt of ["1106", "1004", "01", undefined])
    assert.throws(() => conservativeRatioBound({ ...input, movedAt }));
  assert.equal(conservativeRatioBound({
    ...input, movedAt: "2", lastCrank: "3", quotePublication: "3", now: "3",
  }).earliestBasePublication, "0");
});

test("the offline demo shows both sides of the inclusive deadline", () => {
  const cli = fileURLToPath(new URL("../examples/solana/percolator/deadline.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [cli], { encoding: "utf8", timeout: 10_000 });
  assert.match(output, /1205/);
  assert.match(output, /Slot 1150 is within budget/);
  assert.match(output, /Slot 1151 is expired/);
});
