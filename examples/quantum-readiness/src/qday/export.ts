import { mkdir } from "node:fs/promises";
import { signature } from "@solana/kit";
import { devnet, rpc, builderAddress } from "../devnet";
import { RPC_URL } from "../env";
import { authority } from "./instructions";
import {
  bind,
  check,
  json,
  labels,
  load,
  record,
  type Label,
} from "./receipts";
import { capture, validateSnapshot, verifyHandover } from "./stack";
import { creation, proof } from "./token";

export type Mode = "--offline" | "--live" | "--save";

async function readTransaction(label: Label, offline: boolean) {
  const saved = await load(label);
  check(saved, "Missing public receipt " + label);
  const response = offline
    ? await load("rpc/" + label)
    : await rpc
        .getTransaction(signature(saved.signature), {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 1,
        })
        .send();
  check(response, "No finalized transaction available for " + label);
  return { label, response, tx: await bind(label, saved, response) };
}

export async function verifyStack(mode: Mode) {
  const offline = mode === "--offline";
  if (!offline)
    check(
      RPC_URL === "https://api.devnet.solana.com" &&
        (await rpc.getGenesisHash().send()) === devnet,
      "Public devnet only",
    );
  const init = await readTransaction("10-create", offline);
  const minted = await readTransaction("10-mint", offline);
  const change = await readTransaction("10-handover", offline);
  check(
    init.tx.slot <= minted.tx.slot && minted.tx.slot <= change.tx.slot,
    "Unexpected transaction order",
  );
  const mint = await creation(init.tx);
  const issued = await proof(minted.tx, mint);
  await verifyHandover(change.tx);
  const bank = offline
    ? await load("10-snapshot")
    : await capture(mint, change.tx.slot, true);
  const current = await validateSnapshot(mint, bank, change.tx.slot, true);
  check(
    current.deploy.upgradeAuthority === authority,
    "Upgrade authority mismatch",
  );
  if (mode === "--save") {
    await mkdir("evidence/rpc", { recursive: true });
    for (const { label, response } of [init, minted, change]) {
      if (await load("rpc/" + label)) await readTransaction(label, true);
      else await record("rpc/" + label, response);
    }
    // Preserve the first complete snapshot. Every subsequent run rechecks it independently.
    if (!(await load("10-snapshot"))) await record("10-snapshot", bank);
    return verifyStack("--offline");
  }
  return {
    source: offline ? "archived RPC" : "public devnet RPC",
    genesis: devnet,
    commitment: "finalized",
    feePayer: builderAddress,
    create: init.tx.signature,
    issued,
    handover: change.tx.signature,
    ...current,
  };
}

if (import.meta.main) {
  const mode = process.argv[2];
  check(
    process.argv.length === 3 &&
      (mode === "--offline" || mode === "--live" || mode === "--save"),
    "Use --offline, --live or --save",
  );
  console.log(json(await verifyStack(mode)));
}
