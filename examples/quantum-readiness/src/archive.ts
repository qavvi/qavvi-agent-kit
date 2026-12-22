import { signature } from "@solana/kit";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { rpc, devnet } from "./devnet";
export const labels = [
  "01-join",
  "02-wallet",
  "02-transfer",
  "06-swap",
  "07-member",
  "07-create",
  "07-airlock",
  "08-rotation",
  "08-proof",
  "04-deploy",
  "04-gate",
  "05-deploy",
  "05-prepare",
  "05-replay-setup",
  "05-verify",
  "09-deploy",
  "09-upload-0",
  "09-upload-2619",
  "09-upload-5238",
  "09-verify",
] as const;

export const deploymentLabels = [
  "03-reuse",
  "03-buffer",
  "03-write-0",
  "03-write-3072",
  "03-write-6144",
  "03-write-9216",
  "03-deploy",
] as const;
if (import.meta.main) {
  if ((await rpc.getGenesisHash().send()) !== devnet)
    throw new Error("Devnet required");
  await mkdir("evidence/rpc", { recursive: true });
  const selected = process.argv.includes("--deployment-only")
    ? deploymentLabels
    : [
        ...labels,
        ...deploymentLabels,
        "03-vault",
        "10-create",
        "10-mint",
        "10-handover",
      ];
  for (const label of selected) {
    const original = JSON.parse(
      await readFile("evidence/" + label + ".json", "utf8"),
    );
    const landed = await rpc
      .getTransaction(signature(original.signature), {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
    if (
      !landed ||
      landed.meta?.err !== null ||
      String(landed.slot) !== original.slot ||
      String(landed.meta.fee) !== original.fee ||
      String(landed.meta.computeUnitsConsumed) !== original.units ||
      landed.transaction[0] !== original.wire
    )
      throw new Error("Mismatch at " + label);
    if (process.argv.includes("--save"))
      await writeFile(
        "evidence/rpc/" + label + ".json",
        JSON.stringify(
          landed,
          (_, v) => (typeof v === "bigint" ? String(v) : v),
          2,
        ) + "\n",
        { flag: "wx" },
      );
    console.log(
      label,
      "finalized",
      landed.slot,
      landed.meta.computeUnitsConsumed,
    );
    await Bun.sleep(1050);
  }
}
