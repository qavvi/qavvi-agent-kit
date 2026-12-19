// Explicit Edgenet-only disposable pilot. No wallet or RPC overrides.
// The setup sponsor and mint are independent of the two native swap signers.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { deriveMlDsa44Address } from "../../src/capsules/typed-signers.js";
import {
  associatedTokenAddress,
  TOKEN_PROGRAM_ID,
} from "../../src/capsules/token.js";
import { inspectMigrationReadiness } from "../../src/capsules/migration.js";
import { edgenetGenesis } from "../../src/capsules/edgenet.js";
import { address } from "../../src/capsules/wire.js";
import {
  planEdgenetSwap,
  inspectEdgenetSwapMessage,
  assembleEdgenetSwap,
  inspectEdgenetSwap,
  inspectEdgenetSwapSettlement,
} from "../../src/capsules/edgenet-swap.js";
import {
  PilotError,
  check,
  rpc,
  pin,
  waitFor,
  submitOnce,
} from "./edgenet-pilot-rpc.mjs";
import {
  buildSetup,
  faucet,
  trade,
  ataProgram,
  mintRent,
  tokenRent,
  buyerStart,
  sellerStart,
} from "./edgenet-swap-setup.mjs";

const final = { commitment: "finalized" };
const network = "edgenet";
const fee = 10_000;
const b64 = (bytes) => Buffer.from(bytes).toString("base64");

async function preflight(addresses) {
  const ready = await inspectMigrationReadiness({ network });
  check(
    ready.canPlan && ready.genesisHash === edgenetGenesis,
    "Inactive Edgenet feature",
  );
  const reserve = Number(ready.reserveLamports);
  check(
    reserve > 0 &&
      buyerStart - Number(trade.lamports) - fee >= reserve &&
      sellerStart >= reserve &&
      faucet - buyerStart - sellerStart - fee - mintRent - 2 * tokenRent >=
        reserve,
    "Unexpected wallet rent",
  );
  for (const [space, rent] of [
    [82, mintRent],
    [165, tokenRent],
  ]) {
    check(
      (await rpc("getMinimumBalanceForRentExemption", [space, final])) === rent,
      "Unexpected SPL rent",
    );
  }
  const { sponsor, mint, buyer, seller } = addresses;
  const fresh = [
    sponsor,
    mint,
    buyer,
    seller,
    associatedTokenAddress(seller, mint),
    associatedTokenAddress(buyer, mint),
  ];
  const snapshot = await rpc("getMultipleAccounts", [
    [...fresh, TOKEN_PROGRAM_ID, ataProgram],
    {
      ...final,
      encoding: "base64",
      minContextSlot: ready.slot,
      dataSlice: { offset: 0, length: 36 },
    },
  ]);
  const rows = snapshot?.value;
  check(
    snapshot?.context?.slot >= ready.slot &&
      new Set(fresh).size === 6 &&
      Array.isArray(rows) &&
      rows.length === 8 &&
      rows.slice(0, 6).every((row) => row === null),
    "Expected fresh disposable addresses",
  );
  check(
    rows[6]?.executable === true &&
      rows[6].owner === "BPFLoaderUpgradeab1e11111111111111111111111" &&
      rows[7]?.executable === true &&
      rows[7].owner === "BPFLoader2111111111111111111111111111111111",
    "Expected the Edgenet SPL and associated token programs",
  );
}

async function run() {
  const directory = mkdtempSync(join(tmpdir(), "qavvi-edgenet-swap-"));
  const save = (name, value) =>
    writeFileSync(
      join(directory, name + ".json"),
      JSON.stringify(value, null, 2) + "\n",
      { flag: "wx", mode: 0o600, flush: true },
    );
  console.log("Private attempt journal", directory);
  const sponsorKey = ed25519.keygen(),
    mintKey = ed25519.keygen();
  const buyerKey = ml_dsa44.keygen(),
    sellerKey = ml_dsa44.keygen();
  try {
    const sponsor = bs58.encode(sponsorKey.publicKey);
    const mint = bs58.encode(mintKey.publicKey);
    const buyer = deriveMlDsa44Address(buyerKey.publicKey).address;
    const seller = deriveMlDsa44Address(sellerKey.publicKey).address;
    const addresses = { sponsor, mint, buyer, seller };
    save("addresses", addresses);
    await preflight(addresses);
    await pin();
    console.log("Requesting 0.01 test SOL at a new Edgenet address", sponsor);
    const airdrop = await rpc("requestAirdrop", [sponsor, faucet, final]);
    check(
      typeof airdrop === "string" && /^[0-9a-zA-Z]{60,90}$/.test(airdrop),
      "Invalid faucet ID",
    );
    save("airdrop", { airdrop });
    const funding = await waitFor(async () => {
      const result = await rpc("getBalance", [sponsor, final]);
      return result.value ? result : null;
    });
    check(
      funding.value === faucet && Number.isSafeInteger(funding.context?.slot),
      "Unexpected funding",
    );
    const block = await rpc("getLatestBlockhash", [
      { ...final, minContextSlot: funding.context.slot },
    ]);
    check(block.context.slot >= funding.context.slot, "Stale blockhash");
    const setupMessage = buildSetup(addresses, address(block.value.blockhash));
    const quote = await rpc("getFeeForMessage", [
      b64(setupMessage),
      { ...final, minContextSlot: block.context.slot },
    ]);
    check(
      quote.context.slot >= block.context.slot && quote.value === fee,
      "Unexpected setup fee",
    );
    const signature = ed25519.sign(setupMessage, sponsorKey.secretKey);
    const setupId = bs58.encode(signature);
    const setupWire = b64(
      Buffer.concat([
        Buffer.of(2),
        signature,
        ed25519.sign(setupMessage, mintKey.secretKey),
        setupMessage,
      ]),
    );
    sponsorKey.secretKey.fill(0);
    mintKey.secretKey.fill(0);
    save("setup-attempt", { setupId, setupWire });
    const setup = await submitOnce(
      setupWire,
      setupId,
      Date.now() + 45000,
      quote.context.slot,
      fee,
    );
    save("setup-finalized", setup);
    check(
      setup.version === "legacy" &&
        setup.meta.postBalances[2] === buyerStart &&
        setup.meta.postBalances[3] === sellerStart,
      "Wrong setup balances",
    );
    console.log("Setup finalized at", setup.slot);

    const intent = { buyer, seller, mint, ...trade };
    const plan = await planEdgenetSwap({
      ...intent,
      buyerPublicKey: buyerKey.publicKey,
      sellerPublicKey: sellerKey.publicKey,
    });
    const terms = { ...intent, blockhash: plan.terms.blockhash };
    const deadline = Date.now() + 45000;
    check(
      plan.genesisHash === edgenetGenesis &&
        plan.slot >= setup.slot &&
        plan.feeLamports === fee,
      "Unexpected swap plan",
    );
    const sign = ({ publicKey, secretKey }, wallet) => {
      inspectEdgenetSwapMessage(plan.message, terms);
      const signature = ml_dsa44.sign(plan.message, secretKey, {
        context: bs58.decode(wallet),
      });
      secretKey.fill(0);
      return { publicKey, signature };
    };
    const wire = assembleEdgenetSwap({
      terms,
      buyer: sign(buyerKey, buyer),
      seller: sign(sellerKey, seller),
    });
    const { transactionId } = inspectEdgenetSwap(wire, terms);
    save("swap-attempt", { terms, transactionId, wire: b64(wire) });
    const record = await submitOnce(
      b64(wire),
      transactionId,
      deadline,
      plan.slot,
      fee,
    );
    save("swap-finalized", record);
    inspectEdgenetSwapSettlement(record, { terms, transactionId, wire });
    check(
      record.version === 2 &&
        record.meta.postBalances[0] ===
          buyerStart - Number(trade.lamports) - fee &&
        record.meta.postBalances[1] === sellerStart + Number(trade.lamports),
      "Unexpected swap effects",
    );
    save("public", {
      network,
      genesisHash: edgenetGenesis,
      sponsor,
      airdrop,
      setupId,
      setup,
      terms,
      transactionId,
      record,
    });
    console.log("Native swap finalized", record.slot, transactionId);
  } finally {
    for (const key of [sponsorKey, mintKey, buyerKey, sellerKey])
      key.secretKey.fill(0);
  }
}

if (process.argv.length === 3 && process.argv[2] === "--send-on-edgenet") {
  try {
    await run();
  } catch (error) {
    console.error(
      error instanceof PilotError ? error.message : "Edgenet swap stopped.",
      "Check the journal and transaction IDs before taking any further action.",
    );
    process.exitCode = 1;
  }
} else {
  console.log(
    "Only --send-on-edgenet requests 0.01 test SOL, creates a disposable SPL mint and swaps 0.001 test SOL for one test token with two fresh ML-DSA-44 wallets. Setup and swap each cost 10,000 test lamports.",
  );
  if (process.argv.length !== 2) process.exitCode = 2;
}
