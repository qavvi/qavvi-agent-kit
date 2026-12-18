#!/usr/bin/env node
// Local operator only. No signer or payment commands are installed in the SDK.
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { readFileSync, lstatSync } from "node:fs";
import { createHash } from "node:crypto";
import { Writable } from "node:stream";
import {
  release,
  reportPilot,
  submitPilotStep,
  verifyStep,
} from "./vault-run.mjs";
import { readAttempt } from "./vault-journal.mjs";
import { vaultAddresses } from "../src/capsules/vault-instructions.js";
import { inspectVaultDeployment } from "../src/capsules/vault-deployment.js";
import { inspectVaultAccounts } from "../src/capsules/vault-accounts.js";
import { address } from "../src/capsules/wire.js";
import * as identities from "./vault-identity.mjs";

const dir = join(homedir(), ".config", "qavvi", "vault-pilot-v1");
const file = join(dir, "operator.sealed");
const actions = ["register", "fund", "swap", "collect", "refund", "exit"];
const [command, ...args] = process.argv.slice(2);
const print = (obj) => console.log(JSON.stringify(obj, null, 2));
const usage = `Pilot commands
  status                         Read mainnet prices, program presence and rent
  artifact <file.so>             Check local binary against the tested release
  inspect <authority> <slot>     Check the deployed binary and upgrade policy
  init                           Create an encrypted, dedicated pilot identity
  addresses                      Show the payer, vault and token addresses
  balances <authority> <slot>    Read finalized accounts for this identity
  run <step> <authority> <slot> <max-debit-lamports> [minimum-raw-USDC]
  verify <step>                  Check a saved attempt against finalized state
  recover-payer                  Write an unencrypted local recovery file

Steps: register, fund, swap, collect, refund, exit. Only swap takes a minimum.
Supply the trusted upgrade authority or "immutable" and deployment slot.
No action runs by default. Use a dedicated pilot wallet only.`;
async function ask(label, hidden = false) {
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw Error("An interactive terminal is required.");
  const sink = hidden
    ? new Writable({
        write(chunk, enc, cb) {
          cb();
        },
      })
    : process.stderr;
  const rl = createInterface({
    input: process.stdin,
    output: sink,
    terminal: true,
    historySize: 0,
  });
  const ac = new AbortController();
  rl.once("SIGINT", () => ac.abort());
  try {
    if (hidden) process.stderr.write(label);
    return await rl.question(hidden ? "" : label, { signal: ac.signal });
  } finally {
    rl.close();
    if (hidden) process.stderr.write("\n");
  }
}
const publicData = ({ feePayer, publicKey }) => ({
  feePayer,
  authorityHash: createHash("sha256").update(publicKey).digest("hex"),
  ...vaultAddresses(release.programId, publicKey),
});
function pins(a, s) {
  if (!/^[1-9]\d{0,14}$/.test(s))
    throw Error("Expected the approved deployment slot.");
  return {
    ...release,
    upgradeAuthority: a === "immutable" ? null : address(a),
    deploymentSlot: Number(s),
  };
}
async function main() {
  if (command === "status" && !args.length) return print(await reportPilot());
  if (command === "artifact" && args.length === 1) {
    const s = lstatSync(args[0]);
    if (
      !s.isFile() ||
      s.size !== release.codeBytes ||
      createHash("sha256").update(readFileSync(args[0])).digest("hex") !==
        release.codeSha256
    )
      throw Error("Pilot binary does not match.");
    return print({ ...release, localFileMatches: true });
  }
  if (command === "inspect" && args.length === 2)
    return print(await inspectVaultDeployment(pins(...args)));
  if (command === "verify" && args.length === 1 && actions.includes(args[0])) {
    const record = readAttempt(dir, args[0]);
    if (record) print({ step: args[0], signature: record.signature });
    return print(await verifyStep(record));
  }
  if (command === "init" && !args.length) {
    const pass = await ask(
      "New identity passphrase (hidden, 16+ characters): ",
      true,
    );
    if (pass !== (await ask("Repeat passphrase: ", true)))
      throw Error("Passphrases differ.");
    const identity = await identities.createIdentity(file, pass);
    print({ file, ...publicData(identity) });
    console.error(
      "Back up the encrypted file and passphrase separately before funding. Never fund the vault or program address directly.",
    );
    return;
  }
  if (command === "recover-payer" && !args.length) {
    const reply = await ask(
      "This writes an unencrypted Solana CLI key for this pilot payer. Type EXPORT PAYER to proceed: ",
    );
    if (reply !== "EXPORT PAYER") throw Error("Export cancelled.");
    return print(
      await identities.exportPayerFile(file, await ask("Passphrase: ", true)),
    );
  }
  const run =
    command === "run" &&
    actions.includes(args[0]) &&
    args.length === (args[0] === "swap" ? 5 : 4);
  if (
    !run &&
    !(command === "addresses" && !args.length) &&
    !(command === "balances" && args.length === 2)
  ) {
    console.error(usage);
    if (command && command !== "--help") process.exitCode = 2;
    return;
  }
  const pin =
    command === "addresses"
      ? null
      : run
        ? pins(args[1], args[2])
        : pins(...args);
  if (pin) await inspectVaultDeployment(pin);
  const signer = await identities.openIdentity(
    file,
    await ask("Passphrase: ", true),
  );
  try {
    if (!run) {
      const identity = publicData(signer);
      if (command === "addresses") return print(identity);
      const state = await inspectVaultAccounts({
        programId: release.programId,
        feePayer: signer.feePayer,
        publicKey: signer.publicKey,
        minContextSlot: pin.deploymentSlot + 1,
      });
      return print({ ...identity, ...state });
    }
    const [step, , , maxDebitLamports, minimumUsdc = null] = args;
    const output = await submitPilotStep({
      signer,
      dir,
      step,
      authority: pin.upgradeAuthority,
      deploymentSlot: pin.deploymentSlot,
      maxDebitLamports,
      minimumUsdc,
      async approve(review, id) {
        print(review);
        const phrase = "mainnet " + step + " " + id.slice(0, 10);
        const answer = await ask(
          "This spends real funds. Type " + phrase + " to sign and send once: ",
        );
        return answer === phrase ? id : null;
      },
    });
    print(output);
    console.error(
      "Check finality with npm run vault -- verify " +
        step +
        " before continuing.",
    );
  } finally {
    signer.destroy();
  }
}
try {
  await main();
} catch (error) {
  const message =
    error instanceof Error &&
    /^[A-Za-z][A-Za-z0-9 ,./()_-]{1,160}$/.test(error.message)
      ? error.message
      : "Pilot command failed.";
  console.error(message);
  if (command === "run")
    console.error(
      "Do not resubmit. Check the local journal and use verify for a recorded attempt.",
    );
  process.exitCode = 1;
}
