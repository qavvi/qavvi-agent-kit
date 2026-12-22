import {
  address,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  getCompiledTransactionMessageDecoder,
  type Instruction,
  type KeyPairSigner,
} from "@solana/kit";
import {
  createRetryingRpc,
  sendAndConfirmV1,
  signV1Transaction,
  transactionSizeBytes,
  type V1Config,
} from "@quantum-ready/vector-kit";
import { writeFile, readFile, mkdir } from "node:fs/promises";
import { RPC_URL, loadKeypair } from "./env";

export const builderAddress = address(
  "96RTF7dN6HPrXEd6BnoDosPqaSgoGYCS35KGKjwzerYH",
);
export const devnet = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
export const rpc = createRetryingRpc(RPC_URL);
export const commitment = "confirmed";
export const qavviMemo: Instruction = {
  programAddress: address("Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH"),
  data: new TextEncoder().encode("quantum-ready:join:Qavvi"),
};
export async function client() {
  if (
    RPC_URL !== "https://api.devnet.solana.com" ||
    (await rpc.getGenesisHash().send()) !== devnet
  )
    throw new Error("Use the public Solana devnet only.");
  const payer = await loadKeypair();
  if (payer.address !== builderAddress) throw new Error("Unexpected fee payer");
  const balance = (await rpc.getBalance(payer.address, { commitment }).send())
    .value;
  console.log("Devnet builder balance in lamports", String(balance));
  return payer;
}
export async function execute(
  label: string,
  payer: KeyPairSigner,
  instructions: readonly Instruction[],
  config: V1Config = {},
) {
  if (!/^[a-z0-9-]+$/.test(label)) throw new Error("Invalid receipt name");
  if (
    payer.address !== builderAddress ||
    (await rpc.getGenesisHash().send()) !== devnet
  )
    throw new Error("Unexpected network or payer");
  const path = "evidence/" + label;
  await mkdir("evidence", { recursive: true });
  const record = async (suffix: string, data: object) =>
    writeFile(
      path + suffix + ".json",
      JSON.stringify(
        data,
        (_, v) => (typeof v === "bigint" ? v.toString() : v),
        2,
      ) + "\n",
      { flag: "wx" },
    );
  const previous = await readFile(path + ".signed.json", "utf8").catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (previous)
    throw new Error(
      "Check existing signature before any retry: " +
        JSON.parse(previous).signature,
    );
  const lifetime = (await rpc.getLatestBlockhash({ commitment }).send()).value;
  const tx = await signV1Transaction({
    feePayer: payer,
    instructions,
    lifetime,
    config,
  });
  const wire = getBase64EncodedWireTransaction(tx);
  const bytes = transactionSizeBytes(tx);
  const signature = getSignatureFromTransaction(tx);
  const version = getCompiledTransactionMessageDecoder().decode(
    tx.messageBytes,
  ).version;
  if (version !== 1 || bytes > 4096)
    throw new Error("Expected v1 within 4096 bytes");
  const sim = (
    await rpc
      .simulateTransaction(wire, {
        encoding: "base64",
        sigVerify: true,
        commitment,
      })
      .send()
  ).value;
  console.log(
    label,
    bytes,
    "bytes",
    sim.unitsConsumed,
    "CU",
    sim.err ?? "simulated",
  );
  if (sim.err)
    throw new Error(sim.logs?.slice(-6).join("\n") ?? "Simulation failed");
  if (!process.argv.includes("--send")) return;
  const receipt = {
    label,
    genesis: devnet,
    payer: payer.address,
    signature,
    bytes,
    version,
    lifetime,
    explorer: "https://explorer.solana.com/tx/" + signature + "?cluster=devnet",
  };
  await record(".signed", receipt);
  console.log("Tracking", signature);
  const returned = await sendAndConfirmV1(rpc, tx, {
    commitment,
    skipPreflight: false,
  });
  if (returned !== signature) throw new Error("RPC signature mismatch");
  for (let i = 0; i < 10; i++) {
    const landed = await rpc
      .getTransaction(signature, {
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
        commitment,
      })
      .send();
    if (landed) {
      if (
        !landed.meta ||
        landed.meta.err !== null ||
        landed.version !== 1 ||
        landed.transaction[0] !== wire
      )
        throw new Error("Confirmed transaction mismatch or failure");
      await record("", {
        ...receipt,
        slot: landed.slot,
        units: landed.meta.computeUnitsConsumed,
        fee: landed.meta.fee,
        wire,
      });
      console.log(
        "Confirmed and matched signed bytes at slot",
        landed.slot,
        receipt.explorer,
      );
      return;
    }
    await Bun.sleep(1500);
  }
  throw new Error("Transaction readback pending. Do not resend.");
}
if (import.meta.main)
  await execute("01-join", await client(), [qavviMemo], {
    computeUnitLimit: 10_000,
    loadedAccountsDataSizeLimit: 262144,
  });
