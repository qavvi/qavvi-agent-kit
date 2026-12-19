// This operator has no wallet, address, RPC, amount or mainnet options.
// It spends only newly issued faucet lamports in one disposable test run.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { deriveMlDsa44Address } from "../../src/capsules/typed-signers.js";
import {
  buildEdgenetTransfer,
  assembleEdgenetTransfer,
  inspectEdgenetTransfer,
  edgenetGenesis,
  edgenetFee,
} from "../../src/capsules/edgenet.js";
import {
  inspectEdgenetSettlement,
  verifyEdgenetSettlement,
} from "../../src/capsules/edgenet-settlement.js";
import {
  reviewWithQavvi,
  verifyWithQavvi,
} from "../../src/capsules/edgenet-review.js";
import { openCapsuleStore } from "../../src/capsules/store.js";
import { createTransferMessage } from "../../src/capsules/transfer.js";
import {
  createMigrationChallenge,
  planSolMigration,
  inspectMigrationReadiness,
  verifySolMigrationSettlement,
} from "../../src/capsules/migration.js";

const network = "edgenet";
const faucet = 3000000;
const move = 2000000;
const spend = 1000000;
const sourceAfter = faucet - move - edgenetFee;
const payerAfter = move - spend - edgenetFee;
const final = { commitment: "finalized" };
const encoding = {
  encoding: "base64",
  maxSupportedTransactionVersion: 2,
  ...final,
};
const b64 = (bytes) => Buffer.from(bytes).toString("base64");
// Never print a raw RPC response, provider exception, or JSON parser error.
class PilotError extends Error {}
function check(ok, reason) {
  if (!ok) throw new PilotError(reason);
}
function checkReserves(lamports) {
  const reserve = Number(lamports);
  check(
    Number.isSafeInteger(reserve) &&
      reserve > 0 &&
      sourceAfter >= reserve &&
      payerAfter >= reserve &&
      spend >= reserve,
    "Test transfer would leave an account below the rent reserve",
  );
}
function checkMigration(plan, source, sender, publicKey) {
  const message = createTransferMessage({
    sender: source,
    recipient: sender,
    lamports: String(move),
    recentBlockhash: plan.recentBlockhash,
    format: "legacy",
  });
  check(
    plan.destinationProofVerified === true &&
      plan.network === network &&
      plan.genesisHash === edgenetGenesis &&
      plan.source === source &&
      plan.destination === sender &&
      Buffer.from(publicKey).equals(plan.publicKey) &&
      plan.lamports === String(move) &&
      plan.feeLamports === String(edgenetFee) &&
      plan.maxFeeLamports === String(edgenetFee) &&
      plan.sourceAfterLamports === String(sourceAfter) &&
      plan.destinationAfterLamports === String(move) &&
      plan.format === "legacy" &&
      Buffer.from(message).equals(plan.message),
    "Migration review mismatch",
  );
  checkReserves(plan.reserveLamports);
  check(Date.now() < plan.proofExpiresAt, "Migration proof expired");
  return message;
}
async function rpc(method, params = []) {
  const id = crypto.randomUUID();
  const response = await fetch("https://edgenet.solana.com", {
    method: "POST",
    headers: { "content-type": "application/json" },
    redirect: "error",
    cache: "no-store",
    credentials: "omit",
    signal: AbortSignal.timeout(15000),
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  check(
    response.ok && response.body && !response.redirected,
    method + " unavailable",
  );
  const parts = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    check(size <= 65536, "Oversized RPC response");
    parts.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(parts).toString("utf8"));
  check(value.id === id && value.jsonrpc === "2.0", "Wrong RPC response");
  check(!Object.hasOwn(value, "error"), method + " returned an RPC error");
  check(Object.hasOwn(value, "result"), "Missing result");
  return value.result;
}
async function pin() {
  check((await rpc("getGenesisHash")) === edgenetGenesis, "Wrong network");
}
async function waitFor(read) {
  for (let i = 0; i < 40; i++) {
    const record = await read();
    if (record !== null) return record;
    await delay(1100);
  }
  throw new PilotError(
    "Finality pending. Inspect the recorded ID before any further action.",
  );
}
async function submitOnce(wire, id, deadline, minContextSlot) {
  await pin();
  check(Date.now() < deadline, "Approval expired");
  check(
    Number.isSafeInteger(minContextSlot) && minContextSlot > 0,
    "Invalid review slot",
  );
  const sim = await rpc("simulateTransaction", [
    wire,
    {
      encoding: "base64",
      sigVerify: true,
      replaceRecentBlockhash: false,
      commitment: "confirmed",
      minContextSlot,
    },
  ]);
  check(sim?.value?.err === null, "Simulation failed");
  check(
    Number.isSafeInteger(sim.context?.slot) &&
      sim.context.slot >= minContextSlot &&
      Number.isSafeInteger(sim.value.unitsConsumed) &&
      sim.value.unitsConsumed > 0 &&
      Date.now() < deadline,
    "Invalid or late simulation",
  );
  console.log("Simulation passed. Sending once", id);
  const sent = await rpc("sendTransaction", [
    wire,
    {
      encoding: "base64",
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 0,
      minContextSlot: sim.context.slot,
    },
  ]);
  check(sent === id, "Unexpected transaction identifier");
  const record = await waitFor(() => rpc("getTransaction", [id, encoding]));
  check(
    Number.isSafeInteger(record?.slot) &&
      record.slot >= minContextSlot &&
      record.transaction?.[0] === wire &&
      record.transaction[1] === "base64" &&
      record.meta?.err === null &&
      record.meta.fee === edgenetFee,
    "Finalized bytes or execution mismatch",
  );
  return record;
}
async function run() {
  const status = await inspectMigrationReadiness({ network });
  check(
    status.canPlan && status.genesisHash === edgenetGenesis,
    "Edgenet configuration changed",
  );
  checkReserves(status.reserveLamports);
  const dir = mkdtempSync(join(tmpdir(), "qavvi-native-"));
  const save = (name, data) =>
    writeFileSync(join(dir, name), JSON.stringify(data, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  console.log("Local rehearsal journal", dir);
  const legacy = ed25519.keygen();
  const payer = ml_dsa44.keygen();
  const target = ml_dsa44.keygen();
  const store = openCapsuleStore(join(dir, "challenges.sqlite"));
  try {
    const source = bs58.encode(legacy.publicKey);
    const { address: sender } = deriveMlDsa44Address(payer.publicKey);
    const { address: recipient } = deriveMlDsa44Address(target.publicKey);
    const addresses = {
      genesisHash: edgenetGenesis,
      source,
      sender,
      recipient,
    };
    save("addresses.json", addresses);
    await pin();
    const fresh = await rpc("getMultipleAccounts", [
      [source, sender, recipient],
      { ...final, encoding: "base64" },
    ]);
    check(
      fresh.value?.length === 3 && fresh.value.every((v) => v === null),
      "Expected fresh test addresses",
    );
    console.log("Requesting test funds for disposable Edgenet source", source);
    const airdrop = await rpc("requestAirdrop", [source, faucet, final]);
    check(
      typeof airdrop === "string" && /^[0-9A-Za-z]{60,90}$/.test(airdrop),
      "Unexpected faucet ID",
    );
    save("airdrop.json", { airdrop });
    const funded = await waitFor(async () => {
      const { value } = await rpc("getBalance", [source, final]);
      return value || null;
    });
    check(funded === faucet, "Unexpected test funding");
    console.log("Faucet finalized. Planning wallet migration.");
    const intent = {
      network,
      source,
      destination: sender,
      publicKey: payer.publicKey,
      lamports: String(move),
      maxFeeLamports: String(edgenetFee),
    };
    const { challenge, context } = createMigrationChallenge(intent);
    const proof = ml_dsa44.sign(challenge, payer.secretKey, { context });
    const plan = await planSolMigration({ ...intent, challenge, proof });
    const migrationMessage = checkMigration(
      plan,
      source,
      sender,
      payer.publicKey,
    );
    const signature = ed25519.sign(migrationMessage, legacy.secretKey);
    legacy.secretKey.fill(0);
    const migrationId = bs58.encode(signature);
    const migrationWire = b64(
      Buffer.concat([Buffer.of(1), signature, migrationMessage]),
    );
    save("migration-attempt.json", { migrationId, migrationWire });
    const migration = await submitOnce(
      migrationWire,
      migrationId,
      plan.proofExpiresAt,
      plan.slot,
    );
    save("migration-finalized.json", migration);
    const confirmed = await verifySolMigrationSettlement({
      plan,
      signature: migrationId,
    });
    check(
      confirmed.finalized &&
        confirmed.slot === migration.slot &&
        migration.version === "legacy",
      "Migration finality mismatch",
    );
    check(
      migration.meta.preBalances[0] === faucet &&
        migration.meta.preBalances[1] === 0 &&
        migration.meta.postBalances[0] === sourceAfter &&
        migration.meta.postBalances[1] === move,
      "Wrong migration balances",
    );
    console.log("Migration finalized", migration.slot);
    const block = await rpc("getLatestBlockhash", [
      { commitment: "confirmed", minContextSlot: migration.slot },
    ]);
    check(
      Number.isSafeInteger(block.context?.slot) &&
        block.context.slot >= migration.slot,
      "Stale native blockhash",
    );
    const blockhash = block.value.blockhash;
    const terms = { sender, recipient, blockhash, lamports: String(spend) };
    const message = buildEdgenetTransfer(terms);
    const quote = await rpc("getFeeForMessage", [
      b64(message),
      { commitment: "confirmed", minContextSlot: block.context.slot },
    ]);
    check(
      Number.isSafeInteger(quote.context?.slot) &&
        quote.context.slot >= block.context.slot &&
        quote.value === edgenetFee,
      "Unexpected native fee or quote slot",
    );
    const policy = Object.freeze({
      genesisHash: edgenetGenesis,
      sender,
      recipient,
      maxLamports: String(spend),
    });
    const { review, evidence } = await reviewWithQavvi({
      message,
      policy,
      store,
    });
    check(
      evidence.hardwareVerified &&
        Date.now() < evidence.expiresAt &&
        Buffer.from(message).equals(buildEdgenetTransfer(terms)),
      "Hardware review did not cover this transfer",
    );
    save("opening.private.json", { review, policy });
    console.log("Hardware review passed", evidence.workerPin);
    const sig = ml_dsa44.sign(message, payer.secretKey, {
      context: bs58.decode(sender),
    });
    payer.secretKey.fill(0);
    const wire = assembleEdgenetTransfer({
      message,
      publicKey: payer.publicKey,
      signature: sig,
    });
    const { transactionId } = inspectEdgenetTransfer(wire);
    const expected = {
      transactionId,
      wire,
      sender,
      recipient,
      lamports: String(spend),
    };
    save("native-attempt.json", { transactionId, wire: b64(wire) });
    const record = await submitOnce(
      b64(wire),
      transactionId,
      evidence.expiresAt,
      quote.context.slot,
    );
    save("native-finalized.json", record);
    const offline = inspectEdgenetSettlement(record, expected);
    check(
      record.meta.preBalances[0] === move &&
        record.meta.preBalances[1] === 0 &&
        record.meta.postBalances[0] === payerAfter &&
        record.meta.postBalances[1] === spend,
      "Wrong native transfer balances",
    );
    const settlement = await verifyEdgenetSettlement(expected);
    check(
      settlement.finalized && settlement.slot === offline.slot,
      "Settlement did not match",
    );
    const checked = await verifyWithQavvi({ message, policy, review });
    check(
      checked.receiptSha256 === evidence.receiptSha256,
      "Review receipt changed",
    );
    save("public.json", {
      network,
      ...addresses,
      airdrop,
      migrationId,
      migration,
      transactionId,
      lamports: String(spend),
      record,
    });
    console.log(
      JSON.stringify(
        { network, ...settlement, privateReviewChecked: true },
        null,
        2,
      ),
    );
  } finally {
    legacy.secretKey.fill(0);
    payer.secretKey.fill(0);
    target.secretKey.fill(0);
    store.close();
  }
}
if (process.argv.length === 3 && process.argv[2] === "--send-on-edgenet") {
  try {
    await run();
  } catch (e) {
    console.error(
      e instanceof PilotError
        ? e.message
        : "Edgenet rehearsal stopped. Check the journal and recorded transaction IDs before any further action.",
    );
    process.exitCode = 1;
  }
} else {
  console.log(
    "Only --send-on-edgenet requests test funds, migrates 0.002 test SOL and sends 0.001 test SOL with native ML-DSA-44. No other wallet or cluster is supported.",
  );
  if (process.argv.length !== 2) process.exitCode = 2;
}
