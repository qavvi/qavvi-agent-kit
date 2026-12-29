import { pathToFileURL } from "node:url";

const maxSlot = (1n << 64n) - 1n;

function uint64(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value))
    throw TypeError("Expected an unsigned decimal integer.");
  const n = BigInt(value);
  if (n > maxSlot) throw RangeError("Input exceeds uint64.");
  return n;
}

const min = (a, b) => a < b ? a : b;

// Proposed age gate for two slot-based feeds. The caller must bind each
// publication to the observation used in the mark. A later crank or read
// cannot replace a publication slot. No feed authentication or execution.
export function ratioDeadline({
  maxStalenessSlots, budgetSlots, basePublication, quotePublication, lastCrank, now,
}) {
  const s = uint64(maxStalenessSlots);
  const budget = uint64(budgetSlots);
  const base = uint64(basePublication);
  const quote = uint64(quotePublication);
  const crank = uint64(lastCrank);
  const current = uint64(now);
  if (base > crank || quote > crank || crank > current)
    throw RangeError("Both publications must precede or equal the crank, which cannot be in the future.");

  const coreThrough = min(maxSlot, crank + s);
  const baseThrough = min(maxSlot, base + budget);
  const quoteThrough = min(maxSlot, quote + budget);
  const validThrough = min(coreThrough, min(baseThrough, quoteThrough));
  return {
    coreThrough: String(coreThrough),
    baseThrough: String(baseThrough),
    quoteThrough: String(quoteThrough),
    validThrough: String(validThrough),
    remainingSlots: String(current > validThrough ? 0n : validThrough - current),
    expired: current > validThrough,
  };
}

// Use only when the average update at movedAt is bound to the decision and
// its source passed the slot feed age limit at that update. Failure here is
// inconclusive: the exact publication could be later and still fit the budget.
export function conservativeRatioBound({
  movedAt, maxFeedAgeSlots, maxStalenessSlots, budgetSlots, quotePublication, lastCrank, now,
}) {
  const moved = uint64(movedAt);
  const age = uint64(maxFeedAgeSlots);
  const crank = uint64(lastCrank);
  if (moved > crank || crank - moved > uint64(maxStalenessSlots))
    throw RangeError("Average update must be within the adapter window at the crank.");
  const earliestBasePublication = String(moved > age ? moved - age : 0n);
  const result = ratioDeadline({
    basePublication: earliestBasePublication, quotePublication, maxStalenessSlots, budgetSlots, lastCrank, now,
  });
  return {
    earliestBasePublication,
    certifiedThrough: result.validThrough,
    withinAgeBound: !result.expired,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const pair = {
    maxStalenessSlots: "100", budgetSlots: "150", basePublication: "1000",
    quotePublication: "1105", lastCrank: "1105",
  };
  const earlier = ratioDeadline({
    ...pair, quotePublication: "1104", lastCrank: "1104", now: "1104",
  });
  const latest = ratioDeadline({ ...pair, now: pair.lastCrank });
  console.log("Synthetic slot feeds. Proposed age check only.");
  console.log("Base published at 1000. Average moved at 1005 (F = 5). S = 100, B = 150.");
  console.log(`Crank and quote refreshed from 1104 to 1105. Core ceiling moved from ${earlier.coreThrough} to ${latest.coreThrough}.`);
  console.log(`Base deadline stayed at ${latest.baseThrough}. Quote deadline is ${latest.quoteThrough}.`);
  console.log(`Proposed deadline is ${latest.validThrough} inclusive. ${latest.remainingSlots} slots remain at 1105.`);
  for (const now of ["1150", "1151"]) {
    const check = ratioDeadline({ ...pair, now });
    console.log(`Slot ${now} is ${check.expired ? "expired" : "within budget"}.`);
  }
  const at = "1151";
  const oldBase = ratioDeadline({ ...pair, now: at });
  const freshBase = ratioDeadline({ ...pair, basePublication: "1105", now: at });
  console.log("Same mark, same crank at 1105, evaluated at 1151.");
  console.table([["1000", oldBase], ["1105", freshBase]].map(([base, check]) => ({
    basePublished: base,
    baseAge: String(BigInt(at) - BigInt(base)),
    coreThrough: check.coreThrough,
    pairThrough: check.validThrough,
    withinAgeBudget: !check.expired,
  })));
  const bound = conservativeRatioBound({
    movedAt: "1005", maxFeedAgeSlots: "5", maxStalenessSlots: "100",
    budgetSlots: "150", quotePublication: "1105", lastCrank: "1105", now: at,
  });
  console.log("Using only the average update and feed-age guarantee, the earliest possible base publication is " +
    bound.earliestBasePublication + ". Age is guaranteed through " + bound.certifiedThrough + ".");
  // Hypothetical only. An app-level cutoff cannot change Core's exit rules.
  console.log("If only Core's young-price test were shortened, the two age checks would leave a gap of " +
    (BigInt(oldBase.coreThrough) - BigInt(oldBase.validThrough)) + " slots before wind-down age eligibility.");
}
