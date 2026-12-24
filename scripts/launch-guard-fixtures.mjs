// Deterministic public test inputs only. No RPC or wallet. Secrets stay local.
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  assertLaunchGuard,
  deriveLaunchGuard,
  executeLaunchGuard,
  initializeLaunchGuard,
  inspectLaunchGuard,
  launchGuardAta,
  launchGuardComputeBudget,
  launchGuardProgram,
  launchGuardToken2022,
  launchGuardQueueDigest,
  queueLaunchGuard,
} from "../src/launch-guard.mjs";
import {
  buildGuardedSale,
  guardedSaleInstructions,
  verifyGuardedSale,
} from "../src/guarded-sale.mjs";

const day = 86_400;
const start = 1_800_000_000;
const firstSlot = 1_000;
const cliffSlot = firstSlot + 2 * day * 2.5; // Synthetic 400 ms slots.
const seed = (name) =>
  sha256(Buffer.from("Launch Guard public VM fixture only. " + name));
const key = (name) => bs58.encode(ed25519.getPublicKey(seed(name)));
const creator = key("creator");
// Reuse the public mint snapshot. All keys, ATAs, balances, and activity
// other than the Token-2022 mint account are synthetic.
const useToken2022 = process.argv.includes("--token-2022");
const mint = useToken2022
  ? JSON.parse(
      readFileSync(
        new URL("../tests/fixtures/authorities/qavvi.json", import.meta.url),
      ),
    ).address
  : key("mint");
const buyer = key("buyer");
const seller = key("seller");
const { publicKey, secretKey } = ml_dsa44.keygen(seed("project"));
const policy = {
  creator,
  mint,
  publicKey,
  unlockAt: start + 2 * day,
  noticeSeconds: day,
  capAmount: "5000000",
  ...(useToken2022 ? { tokenProgram: launchGuardToken2022 } : {}),
};
const terms = {
  buyer,
  seller,
  lamports: "20000000",
  amount: "1000000",
  decimals: 6,
  blockhash: bs58.encode(seed("synthetic blockhash")),
};
const { guard, vault, destination } = deriveLaunchGuard(policy);

function request(slot, nonce) {
  const withdrawal = {
    nonce,
    amount: policy.capAmount,
    slot,
    validUntilSlot: slot + 150,
  };
  const signature = ml_dsa44.sign(
    launchGuardQueueDigest(policy, withdrawal),
    secretKey,
    { extraEntropy: false },
  );
  return queueLaunchGuard(policy, withdrawal, signature);
}

function condition(
  slot,
  expectedNonce,
  requireNoPending,
  minLocked,
  horizonSeconds,
) {
  return {
    minLocked,
    horizonSeconds,
    slot,
    validUntilSlot: slot + 150,
    expectedNonce,
    requireNoPending,
  };
}

const sale = condition(firstSlot, "0", true, "50000000", day - 1);
const beforeCliff = condition(cliffSlot - 20, "1", false, "50000000", 7);
const atCliff = { ...beforeCliff, horizonSeconds: 8 };
const remaining = { ...atCliff, minLocked: "45000000" };
const order = (requirement) =>
  guardedSaleInstructions(policy, requirement, terms);

function signedPacket() {
  const wire = buildGuardedSale(policy, sale, terms);
  const message = wire.subarray(129);
  wire.set(ed25519.sign(message, seed("buyer")), 1);
  wire.set(ed25519.sign(message, seed("seller")), 65);
  if (!verifyGuardedSale(policy, sale, terms, wire))
    throw Error("Bad test signatures.");
  return wire;
}

// Decode actual VM account bytes with the SDK, independent of the Rust parser.
function inspectSnapshot() {
  const snapshot = JSON.parse(readFileSync(0, "utf8"));
  for (const account of [snapshot.guard, snapshot.mint, snapshot.vault]) {
    account.data = Uint8Array.from(Buffer.from(account.data, "base64"));
  }
  return [beforeCliff, remaining].map(
    (c) => inspectLaunchGuard(policy, c, snapshot).locked,
  );
}

function fixtures() {
  return {
    program: launchGuardProgram,
    creator,
    mint,
    buyer,
    seller,
    guard,
    vault,
    destination,
    buyerAta: launchGuardAta(buyer, mint, policy.tokenProgram),
    sellerAta: launchGuardAta(seller, mint, policy.tokenProgram),
    blockhash: terms.blockhash,
    packet: signedPacket(),
    prepareBudget: launchGuardComputeBudget("prepare"),
    queueBudget: launchGuardComputeBudget("queue"),
    setup: initializeLaunchGuard(policy),
    queue: request(firstSlot, "0"),
    secondQueue: request(cliffSlot, "1"),
    execute: executeLaunchGuard(policy, "1"),
    secondExecute: executeLaunchGuard(policy, "2"),
    sale: order(sale),
    pending: order({ ...sale, expectedNonce: "1" }),
    beforeCliff: order(beforeCliff),
    atCliff: order(atCliff),
    remaining: order(remaining),
    after: assertLaunchGuard(
      policy,
      condition(cliffSlot, "1", true, "45000000", 1),
    ),
  };
}

try {
  const out = process.argv.includes("--inspect")
    ? inspectSnapshot()
    : fixtures();
  process.stdout.write(
    JSON.stringify(out, (_, value) =>
      value instanceof Uint8Array
        ? Buffer.from(value).toString("base64")
        : value,
    ),
  );
} finally {
  secretKey.fill(0);
}
