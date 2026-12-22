import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { getBase64EncodedWireTransaction } from "@solana/kit";
import { compileV1Transaction } from "@quantum-ready/vector-kit";
import { builderAddress } from "../devnet";
import {
  config,
  label,
  prepare,
  program,
  prove,
  recipient,
  system,
} from "./vault";
import { requireFailure } from "./simulations";
import { verifyPayment } from "./verify";

const dummy = new Uint8Array(41);
const plan = await prepare(program, dummy);

test("the public builder proof uses exactly 32 nonce bytes", () => {
  const proof = prove(program, new Uint8Array(32));
  expect(proof.expected).toBe("pFu0bDV+LQfsguEORcjWUYX+zp6z7fHCUeszv586cS8=");
  expect(proof.instruction.data.subarray(0, 8).toString("hex")).toBe(
    "34f61aa1d3aa56d7",
  );
  expect(() => prove(program, new Uint8Array(31))).toThrow();
});

test("the pinned vault layout pays 0.00075 devnet SOL and keeps a spent marker", () => {
  expect(String(plan.vault)).toBe(
    "EnZBamcdfm6tm34JTBC9wq1cXZyV5TPQhLvoQLvXZ4dy",
  );
  expect(plan.digest.toString("hex")).toBe(
    "c6f28bc00759bee99c9f0f6833317faec2736abe9506d6c1d6a56ee78d230738",
  );
  expect(plan.tombstone.length).toBe(51);
  expect(plan.tombstone[0]).toBe(2);
  expect(plan.tombstone[1]).toBe(254);
  expect(plan.tombstone.readBigUInt64LE(2)).toBe(750_000n);
  expect(plan.open.accounts?.map((a) => a.address)).toEqual([
    builderAddress,
    plan.vault,
    system,
  ]);
  expect(Buffer.from(plan.open.data!).length).toBe(57);
  expect(Buffer.from(plan.open.data!).subarray(0, 8).toString("hex")).toBe(
    "e4dc9b47c7bd3c2d",
  );
  expect(Buffer.from(plan.open.data!).readBigUInt64LE(49)).toBe(750_000n);
});

test("a malformed key or signature is refused locally", async () => {
  await expect(prepare(program, dummy.slice(1))).rejects.toThrow();
  expect(() => plan.spend(new Uint8Array(848))).toThrow();
  expect(() => plan.spend(new Uint8Array(849))).toThrow();
});

test("negative simulations require the expected vault code and instruction index", () => {
  requireFailure({ InstructionError: [1, { Custom: 6000n }] }, 1, 6000);
  for (const err of [
    null,
    "BlockhashNotFound",
    { InstructionError: [0, { Custom: 6000 }] },
    { InstructionError: [1, { Custom: 6001 }] },
    { InstructionError: [1, "ComputationalBudgetExceeded"] },
  ])
    expect(() => requireFailure(err, 1, 6000)).toThrow();
});

test("the simulation envelope carries no valid fee-payer signature", () => {
  const tx = compileV1Transaction({
    feePayer: builderAddress,
    instructions: [plan.open],
    config,
  });
  expect(tx.signatures[builderAddress]).toBeNull();
  const wire = Buffer.from(getBase64EncodedWireTransaction(tx), "base64");
  expect(wire[0]).toBe(0x81);
  expect(wire.subarray(-64).equals(Buffer.alloc(64))).toBe(true);
});

const rpcPath = "evidence/rpc/" + label + ".json";
{
  const original = JSON.parse(
    readFileSync("evidence/" + label + ".json", "utf8"),
  );
  const raw = JSON.parse(readFileSync(rpcPath, "utf8"));
  test("archived payment verifies both signatures and the exact recipient balance change", async () => {
    expect(raw.transaction[0]).toBe(original.wire);
    const { tx, retained, plan } = await verifyPayment(raw, original.signature);
    expect(String(tx.slot)).toBe(String(original.slot));
    expect(retained).toBeGreaterThan(0n);
    const checks = JSON.parse(
      readFileSync("evidence/" + label + "-checks.json", "utf8"),
    );
    expect(plan.vault).toBe(checks.vault);
    expect(checks.signature).toBe(original.signature);
    expect(checks.recipient).toBe(recipient);
    expect(checks.consensusVerified).toBe(false);
  });
  test("the verifier rejects a mismatched signature or an incorrect recipient balance", async () => {
    const { tx } = await verifyPayment(raw, original.signature);
    await expect(verifyPayment(raw, "wrong transaction")).rejects.toThrow();
    const changed = structuredClone(raw);
    const index = tx.accountKeys.findIndex((k) => k.address === recipient);
    changed.meta.postBalances[index] = changed.meta.preBalances[index];
    await expect(verifyPayment(changed, original.signature)).rejects.toThrow();
  });
}
