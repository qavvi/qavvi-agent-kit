// One native v2 transaction, two ML-DSA-44 signers. Neither party gives a
// delegate custody. The SDK holds no signing keys and cannot submit a swap.
import bs58 from "bs58";
import { blake3 } from "@noble/hashes/blake3.js";
import { bytesToHex, concatBytes } from "@noble/hashes/utils.js";
import { address, amount, fields } from "./wire.js";
import { edgenetGenesis, edgenetFee } from "./edgenet.js";
import { checkEdgenetCompute } from "./readiness-inspect.js";
import {
  cloneExecutionRecord,
  denseArray,
  executionRecord,
  ownField,
} from "./readiness-archive.js";
import { edgenetReadRpc } from "./devnet-rpc.js";
import {
  deriveMlDsa44Address,
  inspectTypedTransaction,
} from "./typed-signers.js";
import {
  associatedTokenAddress,
  TOKEN_PROGRAM_ID,
  checkMint,
  checkTokenAccount,
} from "./token.js";
import { inspectMigrationReadiness } from "./migration.js";

const system = "11111111111111111111111111111111";
const domain = new TextEncoder().encode("solana-tx-message-v1");
const fee = 2 * edgenetFee;
const size = 310;
const signedSize = size + 2 * 3734;
const names = [
  "buyer",
  "seller",
  "mint",
  "lamports",
  "tokenAmount",
  "decimals",
];
const encode = (bytes) => btoa(String.fromCharCode(...bytes));
const key = (value) => bs58.decode(address(value));

function check(ok, reason = "Edgenet swap mismatch.") {
  if (!ok) throw Error(reason);
}

function route(intent) {
  const { buyer, seller, mint, lamports, tokenAmount, decimals } = intent;
  check(
    amount(lamports) <= 1_000_000_000n &&
      decimals === 6 &&
      mint !== "So11111111111111111111111111111111111111112",
    "Expected at most 1 test SOL for a six-decimal classic SPL test mint.",
  );
  amount(tokenAmount);
  const source = associatedTokenAddress(seller, mint);
  const destination = associatedTokenAddress(buyer, mint);
  const accounts = [
    buyer,
    seller,
    source,
    destination,
    mint,
    system,
    TOKEN_PROGRAM_ID,
  ];
  check(new Set(accounts).size === 7, "Swap accounts must differ.");
  return { source, destination, accounts };
}

export function buildEdgenetSwap(input) {
  const terms = fields(input, [...names, "blockhash"]);
  const { accounts } = route(terms);
  const payment = new Uint8Array(12);
  payment[0] = 2; // System Transfer (u32 tag)
  new DataView(payment.buffer).setBigUint64(4, amount(terms.lamports), true);
  const token = new Uint8Array(10);
  token[0] = 12; // SPL TransferChecked
  new DataView(token.buffer).setBigUint64(1, amount(terms.tokenAmount), true);
  token[9] = terms.decimals;
  return concatBytes(
    Uint8Array.of(130, 2, 0, 3, 12, 0, 0, 0),
    key(terms.blockhash),
    Uint8Array.of(2, accounts.length),
    ...accounts.map((account) => bs58.decode(account)),
    Uint8Array.of(0x40, 0x0d, 3, 0, 0, 0, 16, 0), // 200k CU, 1 MiB loaded
    Uint8Array.of(5, 2, 12, 0, 6, 4, 10, 0), // Both headers precede both payloads.
    Uint8Array.of(0, 1),
    payment,
    Uint8Array.of(2, 4, 3, 1),
    token,
  );
}

export function inspectEdgenetSwapMessage(message, expected) {
  const terms = fields(expected, [...names, "blockhash"]);
  const canonical = buildEdgenetSwap(terms);
  check(
    message instanceof Uint8Array &&
      message.length === size &&
      canonical.every((byte, i) => message[i] === byte),
    "Swap message differs from the expected terms.",
  );
  const { source, destination } = route(terms);
  return Object.freeze({
    ...terms,
    source,
    destination,
    feePayer: terms.buyer,
    transactionId: bytesToHex(blake3(concatBytes(domain, canonical))),
  });
}

export function inspectEdgenetSwap(wire, expected) {
  check(wire instanceof Uint8Array && wire.length === signedSize);
  const bytes = new Uint8Array(wire);
  const terms = inspectEdgenetSwapMessage(bytes.subarray(0, size), expected);
  const typed = inspectTypedTransaction(bytes);
  check(
    typed.messageBytes === size &&
      typed.signaturesVerified &&
      typed.allMlDsa44 &&
      typed.signers.length === 2 &&
      typed.signers.every((signer) => signer.canonical && signer.writable) &&
      typed.signers[0].address === terms.buyer &&
      typed.signers[1].address === terms.seller,
    "Expected two canonical ML-DSA-44 signers.",
  );
  return Object.freeze({
    ...terms,
    version: 2,
    feePayerScheme: typed.feePayer.scheme,
    messageSha256: typed.messageSha256,
    signaturesVerified: true,
    allMlDsa44: true,
  });
}

function signer(input, expected) {
  const { publicKey, signature } = fields(input, ["publicKey", "signature"]);
  const { address, bump } = deriveMlDsa44Address(publicKey);
  check(
    address === expected &&
      signature instanceof Uint8Array &&
      signature.length === 2420,
    "Wrong swap signer or signature length.",
  );
  return concatBytes(Uint8Array.of(1, bump), publicKey, signature);
}

export function assembleEdgenetSwap(input) {
  const { terms, buyer, seller } = fields(input, ["terms", "buyer", "seller"]);
  const message = buildEdgenetSwap(terms);
  const wire = concatBytes(
    message,
    signer(buyer, terms.buyer),
    signer(seller, terms.seller),
  );
  inspectEdgenetSwap(wire, terms);
  return wire;
}

const finalized = { commitment: "finalized" };
const read = (method, params = []) =>
  edgenetReadRpc(globalThis.fetch, method, params);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
function bank(record, minSlot) {
  check(
    positive(record?.context?.slot) && record.context.slot >= minSlot,
    "Stale Edgenet response.",
  );
  return record.value;
}
function account(row, owner, length) {
  check(
    row?.owner === owner &&
      row.executable === false &&
      row.space === length &&
      positive(row.lamports) &&
      Array.isArray(row.data) &&
      row.data.length === 2 &&
      row.data[1] === "base64" &&
      typeof row.data[0] === "string",
    "Missing or invalid Edgenet swap account.",
  );
  const raw = atob(row.data[0]);
  check(raw.length === length && btoa(raw) === row.data[0]);
  return { owner, data: Uint8Array.from(raw, (c) => c.charCodeAt(0)) };
}

// Only public accounts and the unsigned message leave the client. No wallet,
// RPC overrides, quotes from a third party, or route substitutions.
export async function planEdgenetSwap(input) {
  const { buyerPublicKey, sellerPublicKey, ...intent } = fields(input, [
    ...names,
    "buyerPublicKey",
    "sellerPublicKey",
  ]);
  const { buyer, seller, mint, lamports, tokenAmount, decimals } = intent;
  check(
    deriveMlDsa44Address(buyerPublicKey).address === buyer &&
      deriveMlDsa44Address(sellerPublicKey).address === seller,
    "Expected the pinned ML-DSA-44 buyer and seller.",
  );
  const { accounts } = route(intent);
  const ready = await inspectMigrationReadiness({ network: "edgenet" });
  check(
    ready.canPlan && ready.genesisHash === edgenetGenesis,
    "Inactive Edgenet feature.",
  );
  const snapshot = await read("getMultipleAccounts", [
    accounts.slice(0, 5),
    { ...finalized, encoding: "base64", minContextSlot: ready.slot },
  ]);
  const rows = bank(snapshot, ready.slot);
  check(Array.isArray(rows) && rows.length === 5);
  account(rows[0], system, 0);
  account(rows[1], system, 0);
  check(
    BigInt(rows[0].lamports) >=
      BigInt(lamports) + BigInt(fee) + BigInt(ready.reserveLamports) &&
      BigInt(rows[1].lamports) >= BigInt(ready.reserveLamports),
    "Fund both wallets and retain their rent reserves after the swap fee.",
  );
  const mintInfo = account(rows[4], TOKEN_PROGRAM_ID, 82);
  checkMint(mintInfo, decimals);
  check(
    mintInfo.data[0] === 0 && mintInfo.data[46] === 0,
    "Test mint must have no mint or freeze authority.",
  );
  checkTokenAccount(account(rows[2], TOKEN_PROGRAM_ID, 165), {
    mint,
    owner: seller,
    minAmount: BigInt(tokenAmount),
  });
  checkTokenAccount(account(rows[3], TOKEN_PROGRAM_ID, 165), {
    mint,
    owner: buyer,
    maxCredit: BigInt(tokenAmount),
  });
  const block = await read("getLatestBlockhash", [
    { ...finalized, minContextSlot: snapshot.context.slot },
  ]);
  const { blockhash, lastValidBlockHeight } = bank(
    block,
    snapshot.context.slot,
  );
  check(positive(lastValidBlockHeight));
  const terms = Object.freeze({ ...intent, blockhash });
  const message = buildEdgenetSwap(terms);
  const quote = await read("getFeeForMessage", [
    encode(message),
    { ...finalized, minContextSlot: block.context.slot },
  ]);
  check(
    bank(quote, block.context.slot) === fee,
    "Unexpected Edgenet swap fee.",
  );
  return Object.freeze({
    network: "edgenet",
    genesisHash: edgenetGenesis,
    terms,
    message,
    lastValidBlockHeight,
    slot: quote.context.slot,
    feeLamports: fee,
    broadcastSupported: false,
  });
}

function validate(input) {
  const { terms, transactionId, wire } = fields(input, [
    "terms",
    "transactionId",
    "wire",
  ]);
  check(wire instanceof Uint8Array && wire.length === signedSize);
  const copy = new Uint8Array(wire);
  const swap = inspectEdgenetSwap(copy, terms);
  check(swap.transactionId === transactionId);
  return { swap, wire: copy };
}

// Read only the raw token amount. The RPC's floating-point UI representation
// cannot be used to establish either side of an exact exchange.
function tokens(rows, swap) {
  check(denseArray(rows, 2));
  return [swap.seller, swap.buyer].map((owner, index) => {
    const row = rows.find((item) => ownField(item, "accountIndex") === index + 2);
    const raw = ownField(row, "uiTokenAmount");
    check(
      ownField(row, "owner") === owner &&
        ownField(row, "mint") === swap.mint &&
        ownField(row, "programId") === TOKEN_PROGRAM_ID &&
        ownField(raw, "decimals") === swap.decimals,
    );
    const value = ownField(raw, "amount");
    return value === "0" ? 0n : amount(value);
  });
}

function requireRecord(record) {
  if (record === null)
    throw Object.assign(Error("No finalized Edgenet swap found."), {
      code: "QAVVI_NOT_FINALIZED",
    });
  return record;
}

function observation(record, { swap, wire }, finalized) {
  const { slot, version, transaction, transactionIndex, meta } =
    executionRecord(requireRecord(record), swap);
  check(
    positive(slot) &&
      version === 2 &&
      denseArray(transaction, 2) &&
      transaction[0] === encode(wire) &&
      transaction[1] === "base64" &&
      meta.err === null &&
      meta.returnData == null &&
      meta.fee === fee,
  );
  const loadedAccountsDataSize = checkEdgenetCompute(
    wire, Object.hasOwn(meta, "computeUnitsConsumed") ? meta.computeUnitsConsumed : null, meta,
  );
  if (Object.hasOwn(meta, "status"))
    check(ownField(meta.status, "Ok") === null && Object.keys(meta.status).length === 1);
  if (meta.loadedAddresses != null) {
    const { writable, readonly } = fields(meta.loadedAddresses, ["writable", "readonly"]);
    check(denseArray(writable, 0) && denseArray(readonly, 0));
  }
  for (const group of [meta.innerInstructions, meta.rewards])
    check(group == null || (Array.isArray(group) && group.length === 0));

  const { preBalances: pre, postBalances: post } = meta;
  for (const balances of [pre, post])
    check(
      denseArray(balances, 7) &&
        Array.from(balances).every((n) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0)),
    );
  check(
    BigInt(pre[0]) - BigInt(post[0]) === BigInt(swap.lamports) + BigInt(fee) &&
      BigInt(post[1]) - BigInt(pre[1]) === BigInt(swap.lamports) &&
      pre.slice(2).every((n, i) => n === post[i + 2]),
    "Swap SOL balances or fee differ.",
  );
  const [from, to] = tokens(meta.preTokenBalances, swap);
  const [remaining, received] = tokens(meta.postTokenBalances, swap);
  check(
    from - remaining === BigInt(swap.tokenAmount) &&
      received - to === BigInt(swap.tokenAmount),
    "Swap token balances differ.",
  );
  const report = Object.freeze({
    ...swap,
    slot,
    feeLamports: fee,
    buyerDebitLamports: pre[0] - post[0],
    sellerCreditLamports: post[1] - pre[1],
    buyerTokenCredit: String(received - to),
    sellerTokenDebit: String(from - remaining),
    finalized,
  });
  // Retain the checked amounts in account order for comparison only. Net
  // changes alone cannot distinguish two different starting ledgers.
  return {
    report,
    transactionIndex: transactionIndex ?? null,
    loadedAccountsDataSize,
    computeUnitsConsumed: meta.computeUnitsConsumed ?? null,
    balances: [...pre, ...post, from, to, remaining, received],
  };
}

export function inspectEdgenetSwapSettlement(record, expected) {
  return observation(record, validate(expected), false).report;
}

export function verifyEdgenetSwapPair(record, reference, expected) {
  // Pin both signatures and the terms before reading either caller's record.
  const verified = validate(expected);
  const first = observation(cloneExecutionRecord(record), verified, false);
  const second = observation(cloneExecutionRecord(reference), verified, false);
  check(
    first.report.slot === second.report.slot &&
      first.transactionIndex === second.transactionIndex &&
      first.computeUnitsConsumed === second.computeUnitsConsumed &&
      first.loadedAccountsDataSize === second.loadedAccountsDataSize &&
      first.balances.every((value, i) => value === second.balances[i]),
    "Edgenet swap observations disagree.",
  );
  return Object.freeze({
    ...first.report,
    transactionIndex: first.transactionIndex,
    computeUnitsConsumed: first.computeUnitsConsumed,
    swapReferenceMatched: true,
    independentSourcesVerified: false,
  });
}

async function finalizedRecord(transactionId) {
  check(
    (await read("getGenesisHash")) === edgenetGenesis,
    "Wrong Edgenet genesis hash.",
  );
  return read("getTransaction", [
    transactionId,
    { ...finalized, encoding: "base64", maxSupportedTransactionVersion: 2 },
  ]);
}

export async function verifyEdgenetSwapSettlement(expected) {
  const verified = validate(expected);
  return observation(
    await finalizedRecord(verified.swap.transactionId),
    verified,
    true,
  ).report;
}

// Public explorers start with an ID, not a wallet's private approval. Parse
// only this fixed layout. Rebuild every byte and bind the exact ID before
// reporting the observed trade. This cannot establish a user's prior consent.
export async function lookupEdgenetSwap(transactionId) {
  check(
    typeof transactionId === "string" && /^[a-f0-9]{64}$/.test(transactionId),
  );
  const record = requireRecord(await finalizedRecord(transactionId));
  const encoded = ownField(ownField(record, "transaction"), 0);
  check(
    typeof encoded === "string" &&
      encoded.length === 4 * Math.ceil(signedSize / 3),
  );
  const wire = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
  check(wire.length === signedSize);
  const keyAt = (i) => bs58.encode(wire.subarray(i, i + 32));
  const view = new DataView(wire.buffer);
  const terms = {
    buyer: keyAt(42),
    seller: keyAt(74),
    mint: keyAt(170),
    lamports: String(view.getBigUint64(288, true)),
    tokenAmount: String(view.getBigUint64(301, true)),
    decimals: wire[309],
    blockhash: keyAt(8),
  };
  return observation(record, validate({ terms, wire, transactionId }), true).report;
}
