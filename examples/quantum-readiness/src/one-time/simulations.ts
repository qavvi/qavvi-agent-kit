import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { getBase64EncodedWireTransaction, type Instruction } from "@solana/kit";
import { compileV1Transaction } from "@quantum-ready/vector-kit";
import { builderAddress, commitment, devnet, rpc } from "../devnet";
import { RPC_URL } from "../env";
import { config, program, prove } from "./vault";

export async function checkProgram() {
  assert.equal(RPC_URL, "https://api.devnet.solana.com");
  assert.equal(await rpc.getGenesisHash().send(), devnet);
  const { value } = await rpc
    .getAccountInfo(program, { encoding: "base64", commitment })
    .send();
  assert(value?.executable, "Expected an executable vault program on devnet");
  assert.equal(value.owner, "BPFLoaderUpgradeab1e11111111111111111111111");
  const { instruction, expected } = prove(program, randomBytes(32));
  const { value: result } = await simulate([instruction]);
  assert.equal(result.err, null, "Program failed its prove instruction");
  assert.equal(result.returnData?.programId, program);
  assert.equal(
    result.returnData?.data[0],
    expected,
    "Wrong devnet builder for this program",
  );
}

// The simulations have no fee-payer signature and cannot land as sent.
export async function simulate(instructions: readonly Instruction[]) {
  const tx = compileV1Transaction({
    feePayer: builderAddress,
    instructions,
    config,
  });
  return rpc
    .simulateTransaction(getBase64EncodedWireTransaction(tx), {
      encoding: "base64",
      commitment,
      replaceRecentBlockhash: true,
      sigVerify: false,
    })
    .send();
}

export function requireFailure(err: unknown, index: number, code: number) {
  const tuple = (err as { InstructionError?: unknown[] } | null)
    ?.InstructionError;
  assert(
    Array.isArray(tuple) &&
      tuple.length === 2 &&
      (tuple[0] === index || tuple[0] === BigInt(index)) &&
      typeof tuple[1] === "object" &&
      tuple[1] !== null &&
      "Custom" in tuple[1] &&
      (tuple[1].Custom === code || tuple[1].Custom === BigInt(code)),
    "Expected vault error " +
      code +
      " at instruction " +
      index +
      ", received " +
      JSON.stringify(err, (_, v) => (typeof v === "bigint" ? v.toString() : v)),
  );
}

export async function refused(
  instructions: readonly Instruction[],
  index: number,
  code: number,
) {
  const { value, context } = await simulate(instructions);
  requireFailure(value.err, index, code);
  assert(
    value.logs?.some((line) =>
      line.startsWith(
        "Program " +
          program +
          " failed: custom program error: 0x" +
          code.toString(16),
      ),
    ),
    "Simulation did not identify the vault program as the cause of failure",
  );
  return { slot: context.slot.toString(), instruction: index, code };
}
