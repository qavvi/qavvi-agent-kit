import { expect, test } from "bun:test";
import {
  getTransactionDecoder,
  getPublicKeyFromAddress,
  verifySignature,
} from "@solana/kit";
import {
  landedTransactionFromRpc,
  parseVectorTransaction,
  findMigrations,
  findSystemTransfers,
  vectorRefAt,
  deriveVector,
  verifyMessageFalcon512,
  verifyMessageMlDsa44,
  verifyMessageHash,
  VECTOR_PROGRAM_ID,
  tokenDeltasByOwner,
  lamportDelta,
  type LandedTx,
} from "@quantum-ready/vector-kit";
import { builderAddress, devnet, qavviMemo } from "./devnet";
import { labels, deploymentLabels } from "./archive";
import { target } from "./vector-wallet";
import { outputMint } from "./swap";
import { CPMM_PROGRAM_ID, RECOMMENDED_POOLS } from "./pool";
import { SQUADS_SMART, vaultAddress } from "./squads";
import { airlockTarget } from "./vault";
import { agilityTarget } from "./rotate";
import { readFileSync } from "node:fs";

const load = (path: string) =>
  JSON.parse(readFileSync("evidence/" + path + ".json", "utf8"));
const landed = (
  label: (typeof labels)[number] | (typeof deploymentLabels)[number],
) => landedTransactionFromRpc(load("rpc/" + label));
const vector = (tx: LandedTx) =>
  parseVectorTransaction(tx, [VECTOR_PROGRAM_ID]);
const settings = load("07-settings");
const falcon = new Uint8Array(readFileSync("evidence/falcon-public.bin"));
const xmss = landed("07-member").instructions[0]!.data.slice(1, 42);
const migrations = findMigrations(vector(landed("08-rotation")));
const falconRef = await deriveVector("falcon512", falcon);
const xmssRef = await deriveVector("xmss", xmss);

for (const label of [...labels, ...deploymentLabels])
  test(label + " matches the signed v1 transaction", async () => {
    const tx = landed(label);
    const receipt = load(label);
    const raw = load("rpc/" + label);
    expect(receipt.genesis).toBe(devnet);
    expect(tx.version).toBe(1);
    expect(tx.feePayer).toBe(builderAddress);
    expect(tx.err).toBeNull();
    expect(tx.signature).toBe(receipt.signature);
    expect(tx.slot).toBe(BigInt(receipt.slot));
    expect(tx.sizeBytes).toBe(receipt.bytes);
    expect(tx.sizeBytes).toBeLessThanOrEqual(4096);
    expect(tx.unitsConsumed).toBe(Number(receipt.units));
    expect(raw.transaction[0]).toBe(receipt.wire);
    const signed = getTransactionDecoder().decode(
      Buffer.from(receipt.wire, "base64"),
    );
    expect(
      await verifySignature(
        await getPublicKeyFromAddress(builderAddress),
        signed.signatures[builderAddress]!,
        signed.messageBytes,
      ),
    ).toBe(true);
  });

test("the registration memo uses Qavvi", () => {
  const memo = landed("01-join").instructions[0]!;
  expect(memo.programId).toBe(qavviMemo.programAddress);
  expect(new TextDecoder().decode(memo.data)).toBe("quantum-ready:join:Qavvi");
});
test("the migration keeps the member and vault addresses", async () => {
  expect(migrations).toHaveLength(1);
  const migration = migrations[0]!;
  expect(migration.scheme).toBe("mldsa44");
  expect(migration.vector).toBe(xmssRef.vector);
  const replacement = await vectorRefAt(
    xmssRef.vector,
    "mldsa44",
    migration.key,
  );
  expect(replacement.system).toBe(xmssRef.system);
  expect(settings.members).toEqual([falconRef.system, xmssRef.system]);
  expect(await vaultAddress("smart", settings.settings, 0)).toBe(
    settings.vault,
  );
  const setup = landed("07-create").instructions[0]!;
  expect(setup.programId).toBe(SQUADS_SMART);
  expect(setup.accounts).toContain(settings.settings);
  expect(landed("08-rotation").accountKeys.map((a) => a.address)).not.toContain(
    settings.vault,
  );
});

const schemes = {
  "02-transfer": ["falcon512"],
  "06-swap": ["falcon512"],
  "07-airlock": ["falcon512", "xmss"],
  "08-rotation": ["xmss"],
  "08-proof": ["falcon512", "mldsa44"],
} as const;
for (const label of Object.keys(schemes) as (keyof typeof schemes)[])
  test(label + " verifies each Vector signature locally", () => {
    const tx = landed(label);
    const parsed = vector(tx);
    expect(parsed.advances).toHaveLength(1);
    expect(parsed.verifies.map((v) => v.scheme)).toEqual([...schemes[label]]);
    for (const v of parsed.verifies) {
      expect(v.postQuantum).toBe(true);
      expect(v.vector).toBe(
        v.scheme === "falcon512" ? falconRef.vector : xmssRef.vector,
      );
      expect(v.message).toBe(parsed.advances[0]!.message!);
      const sig = tx.instructions[v.instructionIndex]!.data.slice(
        -v.signatureLength,
      );
      const ok =
        v.scheme === "falcon512"
          ? verifyMessageFalcon512(falcon, v.messageBytes, sig)
          : v.scheme === "xmss"
            ? verifyMessageHash("xmss", xmss, v.messageBytes, sig)
            : v.scheme === "mldsa44" &&
              verifyMessageMlDsa44(migrations[0]!.key, v.messageBytes, sig);
      expect(ok).toBe(true);
    }
  });

test("transfer and both vault proofs paid the assigned recipients", async () => {
  for (const [label, from, to] of [
    ["02-transfer", falconRef.system, target(builderAddress)],
    ["07-airlock", settings.vault, airlockTarget],
    ["08-proof", settings.vault, await agilityTarget()],
  ] as const) {
    const tx = landed(label);
    const inner = tx.instructions.flatMap((i) => i.inner);
    expect(
      findSystemTransfers(inner).some(
        (t) => t.from === from && t.to === to && t.lamports === 1_000_000n,
      ),
    ).toBe(true);
    expect(lamportDelta(tx, to)).toBe(1_000_000n);
    if (label !== "02-transfer")
      expect(
        inner.some(
          (i) =>
            i.programId === SQUADS_SMART &&
            i.accounts.includes(settings.settings),
        ),
      ).toBe(true);
  }
});
test("the Falcon wallet was the Raydium user and received the quoted token", () => {
  const tx = landed("06-swap");
  const swap = tx.instructions
    .flatMap((i) => i.inner)
    .find((i) => i.programId === CPMM_PROGRAM_ID);
  expect(swap?.accounts[0]).toBe(falconRef.system);
  expect(swap?.accounts).toContain(RECOMMENDED_POOLS.qagrv);
  expect(Buffer.from(swap!.data).readBigUInt64LE(8)).toBe(10_000_000n);
  expect(tokenDeltasByOwner(tx, falconRef.system).get(outputMint)).toBe(
    99_144n,
  );
});
