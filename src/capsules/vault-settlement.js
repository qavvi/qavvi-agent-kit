// Read-only vault settlement for a single signed WSOL/USDC swap. A caller
// must pin the program independently. This module cannot certify its binary.
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { mainnetGenesis, mainnetSettlementRpc } from "./devnet-rpc.js";
import { checkRaydiumBalances } from "./pq-settlement.js";
import { createSwapMessage } from "./swap.js";
import { fixtureId, inspectVaultApproval } from "./vault-preview.js";
import { copyBytes } from "./vector-v1.js";
import { address, amount, fields, parseInstruction } from "./wire.js";

const writable = new Set([0, 3, 4, 5, 6, 7, 11]);
// Header, 15 static keys, compute and loaded-data limits, instruction header,
// 13 account indices, signed swap approval, Ed25519 fee payer signature.
const config = 42 + 15 * 32;
const instruction = config + 8;
const indices = instruction + 4;
const body = indices + 13;
const trailer = body + 2453;
const wireLength = trailer + 64;

function check(ok, msg = "Expected one signed v1 vault swap.") {
  if (!ok) throw Error(msg);
}

function inspect(value) {
  const {
    feePayer,
    signature,
    signedTransaction,
    maxFeeLamports,
    ...approval
  } = fields(value, [
    "feePayer",
    "signature",
    "signedTransaction",
    "maxFeeLamports",
    "programId",
    "publicKey",
    "nonce",
    "slot",
    "validUntilSlot",
    "amountIn",
    "minimumAmountOut",
  ]);
  const { programId, amountIn, minimumAmountOut } = approval;
  address(programId);
  address(feePayer);
  const cap = amount(maxFeeLamports);
  const wire = copyBytes(signedTransaction, wireLength);
  const view = new DataView(wire.buffer);
  const units = view.getUint32(config, true);
  const loadedBytes = view.getUint32(config + 4, true);
  check(
    wire[0] === 0x81 &&
      wire[1] === 1 &&
      wire[2] === 0 &&
      wire[3] === 7 &&
      view.getUint32(4, true) === 12 && // No priority fee or extra parameters
      wire[40] === 1 &&
      wire[41] === 15 &&
      units > 0 &&
      units <= 1_400_000 &&
      loadedBytes > 0 &&
      loadedBytes <= 64 * 1024 * 1024 &&
      wire[instruction + 1] === 13 &&
      view.getUint16(instruction + 2, true) === 2453,
  );
  const recentBlockhash = address(bs58.encode(wire.subarray(8, 40)));
  const keys = Array.from({ length: 15 }, (_, i) =>
    bs58.encode(wire.subarray(42 + i * 32, 74 + i * 32)),
  );
  const programIndex = wire[instruction];
  check(
    new Set(keys).size === 15 &&
      keys[0] === feePayer &&
      programIndex >= 8 &&
      keys[programIndex] === programId,
  );
  const accounts = Array.from(wire.subarray(indices, body), (index, i) => {
    check(
      index > 0 &&
        index < keys.length &&
        index !== programIndex &&
        writable.has(i) === index < 8,
    );
    return keys[index];
  });
  check(new Set(accounts).size === 13);
  const feeSignature = wire.subarray(trailer);
  const payerKey = bs58.decode(feePayer);
  const point = ed25519.Point.fromBytes(payerKey);
  check(
    bs58.encode(feeSignature) === signature &&
      !point.isSmallOrder() &&
      point.isTorsionFree() &&
      ed25519.verify(feeSignature, wire.subarray(0, trailer), payerKey, {
        zip215: false,
      }),
    "The signed message does not match the expected fee payer and signature.",
  );
  // The approval verifier reconstructs the vault, both ATAs, pool, mints,
  // reserve vaults and account order from the independent key and policy.
  const { digest, vault, source, destination } = inspectVaultApproval(
    { programId, accounts, data: wire.subarray(body, trailer) },
    approval,
  );
  const terms = {
    kind: "raydium-swap",
    network: "mainnet-beta",
    programId,
    signature,
    feePayer,
    digest,
    vault,
    source,
    destination,
    inputVault: accounts[6],
    outputVault: accounts[7],
    inputMint: accounts[9],
    outputMint: accounts[10],
    inputDecimals: 9,
    outputDecimals: 6,
    pool: accounts[3],
    amountIn,
    minimumAmountOut,
    nonce: approval.nonce,
    reviewSlot: approval.slot,
    validUntilSlot: approval.validUntilSlot,
  };
  // The token program occurs twice in Raydium's inner instruction, but
  // the vault receives that account once. Reconstruct the CPI explicitly.
  const cpi = parseInstruction(
    createSwapMessage({
      ...terms,
      sender: vault,
      genesisHash: mainnetGenesis,
      ammConfig: accounts[2],
      recentBlockhash,
    }),
  );
  const path = {
    keys,
    raydium: cpi.program,
    data: cpi.data,
    accounts: cpi.accounts.map((key) => key.address),
  };
  return { terms, path, wire, cap };
}

// Local signatures alone give no evidence of execution or finality.
export function inspectVaultTransaction(expected) {
  return Object.freeze(inspect(expected).terms);
}

function settle(record, { terms, path, wire, cap }, finalized) {
  if (record === null) {
    const error = Error("No finalized vault transaction found.");
    error.code = "QAVVI_NOT_FINALIZED";
    throw error;
  }
  const { slot, version, transaction, meta } = record;
  check(
    version === 1 &&
      Number.isSafeInteger(slot) &&
      slot >= terms.reviewSlot &&
      slot <= terms.validUntilSlot &&
      Array.isArray(transaction) &&
      transaction.length === 2 &&
      transaction[1] === "base64" &&
      transaction[0] === btoa(String.fromCharCode(...wire)),
    "Transaction differs from the signed vault swap or falls outside its approval window.",
  );
  check(
    meta?.err === null &&
      (!Object.hasOwn(meta, "status") ||
        (meta.status?.Ok === null && Object.keys(meta.status).length === 1)) &&
      Number.isSafeInteger(meta.fee) &&
      meta.fee > 0 &&
      BigInt(meta.fee) <= cap,
    "Vault swap failed or exceeded the network fee cap.",
  );
  if (Object.hasOwn(meta, "loadedAddresses")) {
    const loaded = meta.loadedAddresses;
    check(
      Array.isArray(loaded?.writable) &&
        loaded.writable.length === 0 &&
        Array.isArray(loaded.readonly) &&
        loaded.readonly.length === 0,
    );
  }
  const amountOut = checkRaydiumBalances(
    meta,
    path,
    { ...terms, authority: terms.vault },
    0,
  );
  return Object.freeze({ ...terms, slot, fee: meta.fee, amountOut, finalized });
}

export function inspectVaultSettlement(record, expected) {
  return settle(record, inspect(expected), false);
}

export async function verifyVaultSettlement(expected) {
  // Copy and validate all signed material before the first network read.
  const snapshot = inspect(expected);
  check(
    snapshot.terms.programId !== fixtureId,
    "The test vault cannot settle on mainnet.",
  );
  check(
    (await mainnetSettlementRpc("getGenesisHash", [])) === mainnetGenesis,
    "Wrong Solana network.",
  );
  const record = await mainnetSettlementRpc("getTransaction", [
    snapshot.terms.signature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 1,
    },
  ]);
  return settle(record, snapshot, true);
}
