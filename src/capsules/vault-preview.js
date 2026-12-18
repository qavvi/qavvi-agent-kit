// Rehearsals always use a fixture. An inspector must obtain any alternative
// program identity from the caller, never from the instruction under test.
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, bytesToHex } from "@noble/hashes/utils.js";
import { mainnetGenesis } from "./devnet-rpc.js";
import {
  mainnetPool,
  mainnetAmmConfig,
  quoteMainnetSwap,
} from "./mainnet-quote.js";
import { createSwapMessage, reviewSwap } from "./swap.js";
import { TOKEN_PROGRAM_ID } from "./token.js";
import { address, amount, findPda, fields } from "./wire.js";
import { copyBytes, equalBytes, packSingleProgramV1 } from "./vector-v1.js";

const utf = (s) => new TextEncoder().encode(s);
const domain = utf("qavvi-vault-v1");
export const fixtureId = bs58.encode(sha256(utf("qavvi-vault-v1-unreleased")));
const offlineHash = bs58.encode(sha256(utf("qavvi-vault-v1-offline-only")));
const mainnet = bs58.decode(mainnetGenesis);
const writable = new Set([0, 3, 4, 5, 6, 7, 11]);
const check = (ok, error) => {
  if (!ok) throw Error(error);
};

function validateInput(input) {
  check(amount(input) <= 1_000_000n, "Maximum pilot input is 0.001 WSOL.");
}

// Shared with programs/qavvi-vault. Always reconstruct the account order
// from the pinned market and the expected ML-DSA identity.
export function vaultPlan({
  programId = fixtureId,
  publicKey,
  nonce,
  slot,
  validUntilSlot,
  amountIn,
  minimumAmountOut,
}) {
  const program = address(programId);
  const key = copyBytes(publicKey, 1312);
  const sequence = nonce === "0" ? 0n : amount(nonce);
  check(sequence < 0xffff_ffff_ffff_ffffn, "Exhausted vault nonce.");
  check(
    Number.isSafeInteger(slot) &&
      slot > 0 &&
      Number.isSafeInteger(validUntilSlot) &&
      validUntilSlot >= slot &&
      validUntilSlot - slot <= 150,
    "Invalid vault expiry.",
  );
  validateInput(amountIn);
  const sender = findPda([domain, sha256(key)], program).address;
  const policy = {
    kind: "raydium-swap",
    genesisHash: mainnetGenesis,
    sender,
    pool: mainnetPool,
    ammConfig: mainnetAmmConfig,
    inputMint: "So11111111111111111111111111111111111111112",
    outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    inputDecimals: 9,
    outputDecimals: 6,
    maxAmountIn: amountIn,
    minAmountOut: minimumAmountOut,
  };
  const message = createSwapMessage({
    ...policy,
    amountIn,
    minimumAmountOut,
    recentBlockhash: offlineHash,
  });
  const s = reviewSwap(message, policy);
  const accounts = [
    sender,
    s.authority,
    s.ammConfig,
    s.pool,
    s.source,
    s.destination,
    s.inputVault,
    s.outputVault,
    TOKEN_PROGRAM_ID,
    s.inputMint,
    s.outputMint,
    s.observation,
    s.program,
  ];
  const header = new Uint8Array(33);
  header[0] = 1;
  const view = new DataView(header.buffer);
  view.setBigUint64(1, sequence, true);
  view.setBigUint64(9, BigInt(validUntilSlot), true);
  view.setBigUint64(17, amount(amountIn), true);
  view.setBigUint64(25, amount(minimumAmountOut), true);
  const digest = sha256(
    concatBytes(
      domain,
      mainnet,
      bs58.decode(program),
      header,
      ...accounts.map((a) => bs58.decode(a)),
    ),
  );
  return { program, accounts, digest, header };
}

// The trusted key, nonce, slot and limits must come from the caller. The
// supplied instruction cannot pick its own authority or recipient.
export function inspectVaultApproval(instruction, expected) {
  const { programId, accounts, data } = fields(instruction, [
    "programId",
    "accounts",
    "data",
  ]);
  const terms = fields(expected, [
    ...(Object.hasOwn(expected, "programId") ? ["programId"] : []),
    "publicKey",
    "nonce",
    "slot",
    "validUntilSlot",
    "amountIn",
    "minimumAmountOut",
  ]);
  const plan = vaultPlan(terms);
  check(
    programId === plan.program &&
      Array.isArray(accounts) &&
      accounts.length === plan.accounts.length &&
      plan.accounts.every((address, i) => address === accounts[i]),
    "Unexpected vault program or accounts.",
  );
  const bytes = copyBytes(data, 2453);
  check(
    equalBytes(bytes.subarray(0, 33), plan.header),
    "Unexpected vault terms.",
  );
  check(
    ml_dsa44.verify(bytes.subarray(33), plan.digest, terms.publicKey),
    "Invalid vault signature.",
  );
  return {
    digest: bytesToHex(plan.digest),
    vault: plan.accounts[0],
    source: plan.accounts[4],
    destination: plan.accounts[5],
  };
}

// Exercising the future fee sponsor with a disposable key and fixed fake
// blockhash checks that the signed instruction fits in a v1 transaction.
function checkEnvelope(instruction) {
  const { secretKey, publicKey } = ed25519.keygen();
  try {
    const payer = bs58.encode(publicKey);
    check(
      !instruction.accounts.includes(payer),
      "Fee payer overlaps the swap.",
    );
    const keys = instruction.accounts.map((address, i) => ({
      address,
      writable: writable.has(i),
      signer: false,
    }));
    const message = packSingleProgramV1(
      fixtureId,
      payer,
      offlineHash,
      [{ keys, data: instruction.data }],
      600000,
    );
    const signature = ed25519.sign(message, secretKey);
    check(
      ed25519.verify(signature, message, publicKey, { zip215: false }),
      "Invalid fee signature.",
    );
    return message.length + signature.length;
  } finally {
    secretKey.fill(0);
  }
}

export async function rehearseMainnetSwap(options) {
  const terms = fields(
    options,
    Object.hasOwn(options, "fetch")
      ? ["amountIn", "slippageBps", "fetch"]
      : ["amountIn", "slippageBps"],
  );
  validateInput(terms.amountIn);
  const quote = await quoteMainnetSwap(terms);
  const { publicKey, secretKey } = ml_dsa44.keygen();
  try {
    const expected = {
      publicKey,
      nonce: "0",
      slot: quote.slot,
      validUntilSlot: quote.slot + 90,
      amountIn: quote.amountIn,
      minimumAmountOut: quote.minimumAmountOut,
    };
    const plan = vaultPlan(expected);
    const signature = ml_dsa44.sign(plan.digest, secretKey);
    const instruction = {
      programId: fixtureId,
      accounts: plan.accounts,
      data: concatBytes(plan.header, signature),
    };
    const { digest } = inspectVaultApproval(instruction, expected);
    const transactionBytes = checkEnvelope(instruction);
    check(quote.expiresAt > Date.now(), "Expired quote. Request a new quote.");
    return {
      mode: "local-rehearsal",
      quote,
      digest,
      validUntilSlot: expected.validUntilSlot,
      authorization: "ML-DSA-44",
      feeSignature: "Ed25519",
      transactionBytes,
      broadcast: false,
      settled: false,
    };
  } finally {
    secretKey.fill(0);
  }
}
