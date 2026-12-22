import { readFile, writeFile } from "node:fs/promises";
import {
  address,
  getPublicKeyFromAddress,
  getTransactionDecoder,
  getCompiledTransactionMessageDecoder,
  getBase64EncodedWireTransaction,
  signature,
  verifySignature,
} from "@solana/kit";
import { landedTransactionFromRpc } from "@quantum-ready/vector-kit";
import { rpc, devnet, builderAddress } from "../devnet";

export const labels = ["10-create", "10-mint", "10-handover"] as const;
export type Label = (typeof labels)[number];

export function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}
export const json = (value: unknown) =>
  JSON.stringify(
    value,
    (_, v) => (typeof v === "bigint" ? v.toString() : v),
    2,
  ) + "\n";
export async function record(name: string, value: unknown) {
  await writeFile("evidence/" + name + ".json", json(value), {
    flag: "wx",
    mode: 0o600,
  });
}
export async function load(name: string) {
  const raw = await readFile("evidence/" + name + ".json", "utf8").catch(
    (e) => {
      if (e.code !== "ENOENT") throw e;
    },
  );
  return raw === undefined ? undefined : JSON.parse(raw);
}

function expectedSignature(label: Label, item: Record<string, any>) {
  check(
    item?.label === label &&
      item.payer === builderAddress &&
      item.genesis === devnet &&
      item.version === 1 &&
      item.explorer ===
        "https://explorer.solana.com/tx/" + item.signature + "?cluster=devnet",
    "Wrong devnet receipt",
  );
  return signature(item.signature);
}

// Check a single v1 envelope against independently fetched or archived base64 RPC data.
// The chain status and balance metadata remain RPC observations.
export async function bind(
  label: Label,
  saved: Record<string, any>,
  rpcRecord: Parameters<typeof landedTransactionFromRpc>[0],
) {
  const txid = expectedSignature(label, saved);
  check(
    rpcRecord?.meta?.err === null &&
      rpcRecord.transaction[1] === "base64" &&
      (rpcRecord as { version?: unknown }).version === 1,
    "Expected a successful v1 RPC response",
  );
  const wire = rpcRecord.transaction[0];
  const landed = landedTransactionFromRpc(rpcRecord);
  const count = label === "10-create" ? 2 : 1;
  check(
    landed.version === 1 &&
      landed.signature === txid &&
      landed.feePayer === builderAddress &&
      landed.signatures.length === count &&
      saved.bytes === landed.sizeBytes &&
      landed.sizeBytes <= 4096 &&
      saved.wire === wire &&
      saved.slot === String(landed.slot) &&
      saved.fee === String(landed.fee) &&
      String(saved.units) === String(landed.unitsConsumed),
    "Receipt and landed transaction disagree",
  );
  const tx = getTransactionDecoder().decode(Buffer.from(wire, "base64"));
  const message = getCompiledTransactionMessageDecoder().decode(
    tx.messageBytes,
  );
  check(
    getBase64EncodedWireTransaction(tx) === wire &&
      message.header.numSignerAccounts === count &&
      Object.keys(tx.signatures).length === count &&
      message.lifetimeToken === saved.lifetime?.blockhash,
    "Unexpected signed envelope or blockhash",
  );
  for (const [account, sig] of Object.entries(tx.signatures))
    check(
      sig &&
        (await verifySignature(
          await getPublicKeyFromAddress(address(account)),
          sig,
          tx.messageBytes,
        )),
      "Invalid envelope signature",
    );
  return landed;
}

// A signed receipt reserves each step before broadcast. Recover a missing readback
// from the exact saved transaction signature. No retries of the transaction.
export async function receipt(label: Label, finalized = false) {
  const signed = await load(label + ".signed");
  const saved = await load(label);
  if (!signed) {
    check(!saved, "Missing signed receipt");
    return null;
  }
  const txid = expectedSignature(label, signed);
  const rpcRecord = await rpc
    .getTransaction(txid, {
      commitment: finalized ? "finalized" : "confirmed",
      encoding: "base64",
      maxSupportedTransactionVersion: 1,
    })
    .send();
  check(
    rpcRecord?.meta && rpcRecord.meta.err === null,
    "Check pending signature before continuing. No resend. " + txid,
  );
  if (saved)
    check(
      saved.signature === txid &&
        saved.bytes === signed.bytes &&
        saved.lifetime?.blockhash === signed.lifetime?.blockhash,
      "Signed receipt disagrees with saved readback",
    );
  const entry = saved ?? {
    ...signed,
    slot: String(rpcRecord.slot),
    units: String(rpcRecord.meta.computeUnitsConsumed),
    fee: String(rpcRecord.meta.fee),
    wire: rpcRecord.transaction[0],
  };
  const landed = await bind(label, entry, rpcRecord);
  if (!saved && process.argv.includes("--send")) await record(label, entry);
  return { landed, rpcRecord };
}
