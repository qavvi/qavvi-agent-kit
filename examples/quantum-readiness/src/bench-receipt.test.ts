import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { verifyReceipt } from "./bench-receipt";

function archive(label: string) {
  return JSON.parse(
    readFileSync(
      new URL("../evidence/" + label + ".json", import.meta.url),
      "utf8",
    ),
  );
}
const { signature, wire } = archive("02-transfer");
const fixture = () => archive("rpc/02-transfer");

test("checks the archived transfer and reports execution CU", async () => {
  expect(await verifyReceipt(fixture(), signature, wire)).toEqual({
    units: 167950,
    slot: "535977526",
    fee: "5000",
  });
});

test("checks the accepted repeat transfer to the funded target", async () => {
  const { raw, signature, score, simulations } = JSON.parse(
    readFileSync(
      new URL("../benchmarks/first-vector-536145689.json", import.meta.url),
      "utf8",
    ),
  );
  const result = await verifyReceipt(raw, signature);
  expect(result).toEqual({ units: 167059, slot: "536145689", fee: "5000" });
  expect(raw.meta.preBalances[1]).toBe(1000000);
  expect(raw.meta.postBalances[1]).toBe(2000000);
  expect(score).toBe(result.units);
  expect(Math.min(...simulations.map((s: { min: number }) => s.min))).toBe(
    result.units,
  );
});

test("a different wire or transaction signature cannot replace the selected trial", async () => {
  await expect(verifyReceipt(fixture(), signature, "")).rejects.toThrow(
    "Wire mismatch",
  );
  await expect(verifyReceipt(fixture(), "wrong")).rejects.toThrow(
    "Unexpected transaction",
  );
});

test("a changed signed message fails builder signature verification", async () => {
  const raw = fixture();
  const bytes = Buffer.from(wire, "base64");
  const offset = bytes.indexOf(Buffer.from("0200000040420f0000000000", "hex"));
  expect(offset).toBeGreaterThan(0);
  bytes[offset + 4] = 0;
  raw.transaction[0] = bytes.toString("base64");
  await expect(verifyReceipt(raw, signature)).rejects.toThrow(
    "builder signature",
  );
});

test("another valid Qavvi transaction does not pass as First Vector", async () => {
  const { signature: swap } = archive("06-swap");
  await expect(verifyReceipt(archive("rpc/06-swap"), swap)).rejects.toThrow(
    "Unexpected Falcon or Vector",
  );
});

for (const [name, mutate] of [
  [
    "execution error",
    (r) => {
      r.meta.err = { InstructionError: [2, "InvalidArgument"] };
    },
  ],
  [
    "wrong RPC version",
    (r) => {
      r.version = 0;
    },
  ],
  [
    "missing status",
    (r) => {
      delete r.meta.err;
    },
  ],
  [
    "missing CU",
    (r) => {
      delete r.meta.computeUnitsConsumed;
    },
  ],
  [
    "altered CU",
    (r) => {
      r.meta.computeUnitsConsumed = 163000;
    },
  ],
  [
    "expired authorization",
    (r) => {
      r.slot = 999999999n;
    },
  ],
  [
    "missing CPI",
    (r) => {
      r.meta.innerInstructions = [];
    },
  ],
  [
    "different CPI recipient",
    (r) => {
      r.meta.innerInstructions[0].instructions[0].accounts[1] = 0;
    },
  ],
  [
    "duplicate CPI",
    (r) => {
      r.meta.innerInstructions.push(r.meta.innerInstructions[0]);
    },
  ],
  [
    "unexpected debit",
    (r) => {
      r.meta.postBalances[3] = "18999999";
    },
  ],
  [
    "wrong fee",
    (r) => {
      r.meta.fee = 6000n;
    },
  ],
  [
    "incorrect fee payer debit",
    (r) => {
      r.meta.postBalances[0] = "76730199";
    },
  ],
  [
    "insufficient recipient gain",
    (r) => {
      r.meta.preBalances[1] = 1n;
    },
  ],
  [
    "unexpected account change",
    (r) => {
      r.meta.postBalances[2] = 0n;
    },
  ],
  [
    "missing balance",
    (r) => {
      r.meta.preBalances.pop();
    },
  ],
] as const satisfies readonly (readonly [
  string,
  (raw: ReturnType<typeof fixture>) => void,
])[]) {
  test("rejects " + name, async () => {
    const raw = fixture();
    mutate(raw);
    await expect(verifyReceipt(raw, signature)).rejects.toThrow();
  });
}
