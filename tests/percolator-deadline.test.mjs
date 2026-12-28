import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ratioDeadline } from "../examples/solana/percolator/deadline.mjs";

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

test("the offline demo shows both sides of the inclusive deadline", () => {
  const cli = fileURLToPath(new URL("../examples/solana/percolator/deadline.mjs", import.meta.url));
  const output = execFileSync(process.execPath, [cli], { encoding: "utf8", timeout: 10_000 });
  assert.match(output, /1205/);
  assert.match(output, /Slot 1150 is within budget/);
  assert.match(output, /Slot 1151 is expired/);
});
