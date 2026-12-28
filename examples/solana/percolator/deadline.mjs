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
}
