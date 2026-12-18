// Operator only. Nothing in the browser SDK or MCP server can reach this file.
// Authorize one fixed action at a time. Never reconstruct or resend on errors.
import { createHash, randomUUID } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import {
  inspectVaultDeployment,
  estimateVaultRent,
} from "../src/capsules/vault-deployment.js";
import { inspectVaultMarket } from "../src/capsules/vault-market.js";
import { inspectVaultAccounts } from "../src/capsules/vault-accounts.js";
import { quoteMainnetSwap } from "../src/capsules/mainnet-quote.js";
import {
  actionPlan,
  pilotProgram,
  buildVaultMessage,
  registrationMessage,
  vaultAddresses,
  usdc,
  wsol,
} from "../src/capsules/vault-instructions.js";
import { buildFundingMessage } from "../src/capsules/vault-funding.js";
import {
  inspectVaultTransaction,
  verifyVaultSettlement,
} from "../src/capsules/vault-settlement.js";
import { address, amount, fields } from "../src/capsules/wire.js";
import { readAttempt, reserveAttempt } from "./vault-journal.mjs";
import { checkMessage } from "./vault-identity.mjs";

export const release = Object.freeze({
  programId: pilotProgram,
  codeBytes: 303952,
  codeSha256:
    "272b27f546ac07d946fe4df3ce8f2bd56c96031d1ea94e9a941f61bc55aad09a",
});
export const trade = "500000",
  feeLimit = "5000";
const base64 = (b) => Buffer.from(b).toString("base64");
const check = (ok, msg) => {
  if (!ok) throw Error(msg);
};
const finalized = { commitment: "finalized" };
// Do not export an RPC primitive, accept custom hosts, or relay RPC error data.
async function rpc(method, params) {
  const id = randomUUID();
  const response = await fetch("https://api.mainnet-beta.solana.com", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(12000),
  });
  check(
    response.status === 200 && !response.redirected && response.body,
    "Pilot RPC unavailable.",
  );
  const parts = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    check(bytes <= 128 * 1024, "Oversized pilot response.");
    parts.push(chunk);
  }
  const record = JSON.parse(Buffer.concat(parts).toString("utf8"));
  check(
    record?.jsonrpc === "2.0" &&
      record.id === id &&
      Object.hasOwn(record, "result") &&
      !Object.hasOwn(record, "error"),
    "Pilot RPC rejected the request.",
  );
  return record.result;
}
async function payerReserve(read) {
  const reserve = await read("getMinimumBalanceForRentExemption", [
    0,
    finalized,
  ]);
  check(
    Number.isSafeInteger(reserve) && reserve > 0,
    "Invalid payer rent quote.",
  );
  return BigInt(reserve);
}
function fundingCost(rent) {
  return BigInt(trade) + 2n * amount(rent.tokenAccountLamports);
}
export async function reportPilot() {
  check((await rpc("getGenesisHash", [])) === mainnetGenesis, "Wrong network.");
  const status = await rpc("getAccountInfo", [
    pilotProgram,
    { ...finalized, encoding: "base64", dataSlice: { offset: 0, length: 0 } },
  ]);
  check(
    status?.context?.slot > 0 && Object.hasOwn(status, "value"),
    "Missing program record.",
  );
  const rent = await estimateVaultRent({ codeBytes: release.codeBytes });
  const reserve = await payerReserve(rpc);
  const debits =
    BigInt(rent.setupLamports) + BigInt(trade) + 5n * BigInt(feeLimit);
  const market = await inspectVaultMarket({
    minContextSlot: status.context.slot,
  });
  const quote = await quoteMainnetSwap({ amountIn: trade, slippageBps: 50 });
  return {
    network: "mainnet-beta",
    ...release,
    program: status.value === null ? "absent" : "present-unverified",
    checkedAt: status.context.slot,
    marketDeployment: market.deploymentSlot,
    marketHash: market.codeSha256,
    quoteSlot: quote.slot,
    amountIn: trade,
    estimatedUsdcRaw: quote.expectedAmountOut,
    minimumUsdcRaw: quote.minimumAmountOut,
    rent,
    tradeAndSetupWithFiveFees: String(debits),
    payerReserveLamports: String(reserve),
    minimumPilotPayerLamports: String(debits + reserve),
    sent: false,
  };
}

export function swapRecord(record) {
  check(
    record?.step === "swap" && record.programId === pilotProgram,
    "No pilot swap recorded.",
  );
  const { expected, feePayer, signature, programId, signedTransaction } =
    record;
  return {
    ...expected,
    feePayer,
    signature,
    programId,
    publicKey: Buffer.from(expected.publicKey, "base64"),
    signedTransaction: Buffer.from(signedTransaction, "base64"),
  };
}

const live = {
  deployment: inspectVaultDeployment,
  market: inspectVaultMarket,
  accounts: inspectVaultAccounts,
  rent: estimateVaultRent,
  quote: quoteMainnetSwap,
  rpc,
  settlement: verifyVaultSettlement,
};
const present = (n) => n !== null;
const empty = (n) => n === null || n === "0";
const raw = (n) => BigInt(n ?? 0);
function planTerms(step, base, state, slot, quote, floor) {
  const { source, destination, payerUsdc, payerWsol, nonce, status } = state;
  const clean = empty(source) && empty(destination);
  if (step === "register") {
    check(status === "absent" && clean, "Expected a new, unfunded vault.");
    return;
  }
  check(status === "ready", "Expected a registered vault.");
  check(
    present(source) && present(destination),
    "Missing vault token account.",
  );
  if (step === "fund") {
    check(nonce === "0" && clean, "Expected an empty, unused vault.");
    return;
  }
  check(
    step === "exit" || [payerUsdc, payerWsol].every(present),
    "Missing token account.",
  );
  const common = { ...base, nonce, slot, validUntilSlot: slot + 120 };
  if (step === "swap") {
    check(
      nonce === "0" && source === trade && destination === "0",
      "Unexpected pre-swap balances or nonce.",
    );
    check(
      quote.amountIn === trade &&
        quote.slippageBps === 50 &&
        quote.slot >= state.slot &&
        quote.expiresAt > Date.now() &&
        amount(quote.expectedAmountOut) >= amount(floor),
      "Stale quote or output below your minimum.",
    );
    const minimumAmountOut =
      amount(quote.minimumAmountOut) > amount(floor)
        ? quote.minimumAmountOut
        : floor;
    return { ...common, action: step, amountIn: trade, minimumAmountOut };
  }
  if (step === "collect" || step === "refund") {
    const collect = step === "collect";
    const amountOut = collect ? destination : source;
    check(raw(amountOut) > 0n, "Nothing to withdraw.");
    return {
      ...common,
      action: "withdraw",
      mint: collect ? usdc : wsol,
      amountOut,
    };
  }
  check(
    step === "exit" && clean,
    "Both vault balances must be zero before retirement.",
  );
  return { ...common, action: step };
}

function build(step, base, terms, blockhash, signer) {
  const ctx = { ...base, recentBlockhash: blockhash };
  if (step === "register") return registrationMessage(ctx);
  if (step === "fund") return buildFundingMessage({ ...ctx, amountIn: trade });
  const { digest } = actionPlan(terms);
  return buildVaultMessage(terms, signer.signApproval(digest), blockhash)
    .message;
}

function verifyBank(record, min) {
  check(
    Number.isSafeInteger(record?.context?.slot) && record.context.slot >= min,
    "Stale pilot RPC response.",
  );
  return record.value;
}
function sameState(a, b) {
  for (const field of [
    "status",
    "nonce",
    "payerLamports",
    "vaultLamports",
    "source",
    "destination",
    "payerWsol",
    "payerUsdc",
  ])
    check(
      a[field] === b[field],
      "Vault or payer changed. Review the new state.",
    );
}

// This function is private to the operator command. Tests supply an isolated
// Solana adapter. The CLI always uses the fixed live adapter above.
export async function submitPilotStep(input, api = live) {
  const {
    step,
    signer,
    dir,
    authority,
    deploymentSlot,
    maxDebitLamports,
    minimumUsdc,
    approve,
  } = fields(input, [
    "step",
    "signer",
    "dir",
    "authority",
    "deploymentSlot",
    "maxDebitLamports",
    "minimumUsdc",
    "approve",
  ]);
  check(
    ["register", "fund", "swap", "collect", "refund", "exit"].includes(step),
    "Unknown pilot action.",
  );
  check(
    !readAttempt(dir, step),
    "A signed attempt already exists. Check finality before proceeding.",
  );
  check(
    Number.isSafeInteger(deploymentSlot) && deploymentSlot > 0,
    "Pin a finalized deployment slot.",
  );
  if (authority !== null) address(authority);
  const pins = { ...release, upgradeAuthority: authority, deploymentSlot };
  const cap = amount(maxDebitLamports);
  check(
    step === "swap" ? amount(minimumUsdc) > 0n : minimumUsdc === null,
    "Use a USDC minimum only for a swap.",
  );
  const base = {
    programId: pilotProgram,
    publicKey: Uint8Array.from(signer.publicKey),
    feePayer: address(signer.feePayer),
  };
  const deployed = await api.deployment(pins);
  check(deployed.verified, "Unverified deployment.");
  const state = await api.accounts({ ...base, minContextSlot: deployed.slot });
  const rent = ["fund", "register"].includes(step)
    ? await api.rent({ codeBytes: release.codeBytes })
    : null;
  let cost = BigInt(feeLimit);
  if (step === "register")
    cost += amount(rent.vaultLamports) + 2n * amount(rent.tokenAccountLamports);
  if (step === "fund") cost += fundingCost(rent);
  const reserve = await payerReserve(api.rpc);
  const remainingFees = {
    register: 4n,
    fund: 3n,
    swap: 2n,
    collect: 1n,
    refund: 1n,
    exit: 0n,
  };
  const minimumBalance =
    cost +
    reserve +
    remainingFees[step] * BigInt(feeLimit) +
    (step === "register" ? fundingCost(rent) : 0n);
  check(
    cost <= cap && minimumBalance <= raw(state.payerLamports),
    "Insufficient budget or fee payer balance.",
  );
  if (step === "swap") await api.market({ minContextSlot: state.slot });
  const quote =
    step === "swap"
      ? await api.quote({ amountIn: trade, slippageBps: 50 })
      : null;
  const block = await api.rpc("getLatestBlockhash", [
    { commitment: "confirmed", minContextSlot: quote?.slot ?? state.slot },
  ]);
  const { blockhash } = verifyBank(block, quote?.slot ?? state.slot);
  address(blockhash);
  const slot = block.context.slot;
  const terms = planTerms(step, base, state, slot, quote, minimumUsdc);
  const review = Object.freeze({
    network: "mainnet-beta",
    step,
    feePayer: base.feePayer,
    ...vaultAddresses(pilotProgram, base.publicKey),
    ...pins,
    minimumPayerBalanceLamports: String(minimumBalance),
    maximumPayerDebitLamports: String(cost),
    maxFeeLamports: feeLimit,
    nonce: state.nonce,
    slot,
    ...(step === "fund" ? { lamportsToWrap: trade } : {}),
    ...(terms
      ? {
          approvalDigest: Buffer.from(actionPlan(terms).digest).toString("hex"),
          validUntilSlot: terms.validUntilSlot,
        }
      : {}),
    ...(quote
      ? {
          pool: quote.pool,
          inputWsolRaw: trade,
          estimateUsdcRaw: quote.expectedAmountOut,
          minimumUsdcRaw: terms.minimumAmountOut,
        }
      : {}),
    ...(terms?.mint
      ? {
          withdrawMint: terms.mint,
          amountRaw: terms.amountOut,
          returnTo: base.feePayer,
        }
      : {}),
    ...(step === "exit"
      ? { rentRecipient: base.feePayer, irreversible: true }
      : {}),
  });
  const reviewId = createHash("sha256")
    .update(JSON.stringify(review))
    .digest("hex");
  check((await approve(review, reviewId)) === reviewId, "Action cancelled.");
  // Recheck after human review. No authorization or retry for a changed plan.
  const again = await api.deployment(pins);
  check(again.verified && again.slot >= deployed.slot, "Deployment changed.");
  const current = await api.accounts({
    ...base,
    minContextSlot: Math.max(state.slot, again.slot),
  });
  sameState(state, current);
  if (quote) await api.market({ minContextSlot: current.slot });
  const now = await api.rpc("getSlot", [
    { commitment: "confirmed", minContextSlot: slot },
  ]);
  check(
    Number.isSafeInteger(now) &&
      now >= slot &&
      now - slot <= 75 &&
      (!quote || Date.now() < quote.expiresAt),
    "Approval expired.",
  );
  const message = build(step, base, terms, blockhash, signer);
  // The network can price the envelope with no ML-DSA authorization disclosed.
  const preview = message.slice();
  if (terms) preview.fill(0, -2420);
  const fee = verifyBank(
    await api.rpc("getFeeForMessage", [
      base64(preview),
      { commitment: "confirmed", minContextSlot: now },
    ]),
    now,
  );
  check(
    fee === Number(feeLimit) && (!quote || Date.now() < quote.expiresAt),
    "Unexpected fee or expired quote.",
  );
  const sig = signer.signFee(message);
  check(
    sig.length === 64 &&
      ed25519.verify(sig, message, bs58.decode(base.feePayer), {
        zip215: false,
      }),
    "Invalid payer signature.",
  );
  const signedTransaction = base64(Buffer.concat([message, sig]));
  const signature = bs58.encode(sig);
  const record = {
    step,
    feePayer: base.feePayer,
    programId: pilotProgram,
    signature,
    signedTransaction,
  };
  if (quote) {
    record.expected = {
      publicKey: base64(base.publicKey),
      nonce: terms.nonce,
      slot,
      validUntilSlot: terms.validUntilSlot,
      amountIn: trade,
      minimumAmountOut: terms.minimumAmountOut,
      maxFeeLamports: feeLimit,
    };
    inspectVaultTransaction(swapRecord(record));
  } else record.publicKey = base64(base.publicKey);
  // Persist *before* any RPC can see a usable signed wire, including simulation.
  reserveAttempt(dir, record);
  const result = await api.rpc("simulateTransaction", [
    signedTransaction,
    {
      encoding: "base64",
      sigVerify: true,
      replaceRecentBlockhash: false,
      commitment: "confirmed",
      minContextSlot: now,
    },
  ]);
  const sim = verifyBank(result, now);
  check(
    sim?.err === null &&
      Number.isInteger(sim.unitsConsumed) &&
      sim.unitsConsumed > 0 &&
      result.context.slot - slot <= 100 &&
      (!quote || Date.now() < quote.expiresAt),
    "Simulation failed or approval expired. Inspect the recorded attempt.",
  );
  const id = await api.rpc("sendTransaction", [
    signedTransaction,
    {
      encoding: "base64",
      preflightCommitment: "confirmed",
      skipPreflight: false,
      maxRetries: 0,
      minContextSlot: result.context.slot,
    },
  ]);
  check(
    id === signature,
    "Transaction ID mismatch. Check the saved signature.",
  );
  return { step, signature, finalized: false };
}

// The journal checks the payer signature. Rebuild the exact v1 message too:
// the action label and public key in the local file are not trust anchors.
function verifyAction(record) {
  const { step, feePayer } = record;
  const message = Buffer.from(record.signedTransaction, "base64").subarray(
    0,
    -64,
  );
  const parsed = checkMessage(
    message,
    Buffer.from(record.publicKey, "base64"),
    feePayer,
  );
  check(step === parsed, "Pilot action did not match the signed transaction.");
}

export async function verifyStep(record, api = live) {
  check(record?.programId === pilotProgram, "No pilot attempt recorded.");
  if (record.step === "swap") return api.settlement(swapRecord(record));
  verifyAction(record);
  check(
    (await api.rpc("getGenesisHash", [])) === mainnetGenesis,
    "Wrong network.",
  );
  const receipt = await api.rpc("getTransaction", [
    record.signature,
    { ...finalized, encoding: "base64", maxSupportedTransactionVersion: 1 },
  ]);
  if (receipt === null)
    throw Object.assign(Error("No finalized transaction found."), {
      code: "QAVVI_NOT_FINALIZED",
    });
  check(
    receipt.version === 1 &&
      receipt.meta?.err === null &&
      receipt.transaction?.[0] === record.signedTransaction &&
      receipt.transaction[1] === "base64" &&
      receipt.meta.fee === Number(feeLimit) &&
      Number.isSafeInteger(receipt.slot) &&
      receipt.slot > 0,
    "Finalized transaction failed or did not match.",
  );
  return {
    step: record.step,
    signature: record.signature,
    slot: receipt.slot,
    fee: receipt.meta.fee,
    finalized: true,
  };
}
