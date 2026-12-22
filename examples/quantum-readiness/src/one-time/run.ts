import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { SigningKey } from "@blueshift-gg/solana-winternitz/signer";
import { builderAddress, client, execute } from "../devnet";
import { config, label, prepare, program, recipient } from "./vault";
import { checkProgram, refused, simulate } from "./simulations";
import { readback } from "./verify";

function newSigner() {
  const directory = join(homedir(), ".config", "quantum-ready", "vault-keys");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  assert(
    stat.isDirectory() && (stat.mode & 0o077) === 0,
    "Use a private one-time key directory",
  );
  const root = realpathSync(resolve("."));
  const location = realpathSync(directory);
  assert(
    location !== root && !location.startsWith(root + sep),
    "Store keys outside the checkout",
  );
  return SigningKey.create(
    join(location, "qavvi-devnet-" + randomUUID() + ".key"),
  );
}

async function main() {
  const [target, flag, ...extra] = process.argv.slice(2);
  assert(
    target === program &&
      !extra.length &&
      (flag === undefined || flag === "--send"),
    "Usage: bun src/one-time/run.ts PROGRAM_ID [--send]",
  );
  const send = flag === "--send";
  if (send) {
    for (const suffix of [
      ".signed.json",
      ".json",
      "-checks.json",
      "-preflight.json",
    ]) {
      assert(
        !existsSync("evidence/" + label + suffix),
        "Existing vault attempt. Use verify.ts before proceeding.",
      );
    }
  }
  await checkProgram();
  const payer = send ? await client() : undefined;
  using signer = newSigner();
  const plan = await prepare(program, signer.verifyingKey().toBytes());
  // Exactly one durable signing call per fresh key, even during a dry run.
  const payout = plan.spend(signer.sign(plan.digest).toBytes());
  assert.equal(signer.remaining(), 0);
  const wrong = {
    ...payout,
    accounts: [
      payout.accounts![0]!,
      { ...payout.accounts![1]!, address: builderAddress },
    ],
  };
  const instructions = [plan.open, payout];
  const { value } = await simulate(instructions);
  if (value.err)
    throw Error("Vault preflight failed. " + value.logs?.slice(-6).join("\n"));
  const preflight = {
    program,
    vault: plan.vault,
    recipient,
    simulatedUnits: String(value.unitsConsumed),
    wrongRecipient: await refused([plan.open, wrong], 1, 6000),
    duplicate: await refused([...instructions, payout], 2, 6001),
    afterTopUp: await refused([...instructions, plan.topUp, payout], 3, 6001),
    reopen: await refused([...instructions, plan.open], 2, 6002),
  };
  console.log("Unsigned simulations", preflight);
  if (!payer) return;
  mkdirSync("evidence", { recursive: true });
  writeFileSync(
    "evidence/" + label + "-preflight.json",
    JSON.stringify(preflight, null, 2) + "\n",
    { flag: "wx" },
  );
  // Only this one transaction gets the builder signature. No top-up or retry is submitted.
  await execute(label, payer, instructions, config);
  const receipt = await Bun.file("evidence/" + label + ".json").json();
  console.log(await readback(receipt.signature, true));
}

if (import.meta.main) await main();
