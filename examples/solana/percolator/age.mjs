import { pathToFileURL } from "node:url";

const usage = `Usage: node examples/solana/percolator/age.mjs S F B
  S  Core maxStaleness in slots
  F  Adapter maxFeedAge in slots for slot feeds, seconds for Pyth
  B  Application age budget in slots for slot feeds only
Use three unsigned decimal integers. Example: node examples/solana/percolator/age.mjs 100 5 150`;

function uint64(value) {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(value))
    throw TypeError("Expected an unsigned decimal integer.");
  const n = BigInt(value);
  if (n >= (1n << 64n)) throw RangeError("Input exceeds uint64.");
  return n;
}

// Inputs are UInt64. Bounds use unbounded arithmetic, like the Nat inequalities.
export function ageBounds(maxStaleness, maxFeedAge, budget) {
  if (arguments.length !== 3) throw TypeError("Expected S, F and B.");
  const s = uint64(maxStaleness);
  const f = uint64(maxFeedAge);
  const b = uint64(budget);
  const live = s + f;
  const hybrid = 2n * s + f;
  const room = b - f;
  return {
    scope: "conditional",
    maxStalenessSlots: maxStaleness,
    maxFeedAge,
    budgetSlots: budget,
    liveBaseSlots: String(live),
    ratioQuoteSlots: String(live),
    hybridBaseSlots: String(hybrid),
    hybridMovedAtSlots: String(2n * s),
    liveFitsBudget: live <= b,
    hybridFitsBudget: hybrid <= b,
    liveMaxStalenessSlots: room < 0n ? null : String(room),
    hybridMaxStalenessSlots: room < 0n ? null : String(room / 2n),
    pyth: {
      minAgeAtReadSeconds: "-30",
      maxAgeAtReadSeconds: maxFeedAge,
      liveElapsedSlots: maxStaleness,
      hybridElapsedSlots: String(2n * s),
      currentAgeSeconds: null,
    },
    assumptions: [
      "Synthetic bounds assume ordered slots and a young Core mark set by a matching adapter crank. Live base and ratio quote require fresh readings at that crank.",
      "Hybrid assumes a fresh source at movedAt within S slots before the crank. The bound covers only the last publication that updated the average.",
      "Slot budgets apply only to slot feeds. Pyth checks seconds at the read. Later slots give no upper bound on elapsed seconds.",
      "A null ceiling means F exceeds B. A zero ceiling allows no positive S. Separately, Core requires S from 1 to 1512000 and adapter initialization requires F from 1 to 9000.",
    ],
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log(usage);
  } else {
    try {
      console.log(JSON.stringify(ageBounds(...args), null, 2));
    } catch {
      console.error(usage);
      process.exitCode = 2;
    }
  }
}
