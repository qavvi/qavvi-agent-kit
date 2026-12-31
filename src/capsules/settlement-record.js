// Internal accounting for an already authenticated candidate. These routines
// alone cannot authenticate signatures, hardware, the RPC or chain finality.
import bs58 from "bs58";
import { checkResult, denseArray, executionRecord } from "./readiness-archive.js";
import { TOKEN_PROGRAM_ID } from "./token.js";
import { fields } from "./wire.js";

const rpcError = "Could not verify the finalized Solana RPC record.";

function requireValue(ok, reason = rpcError) {
  if (!ok) throw Error(reason);
}

export function signedCandidate(signature, message) {
  const error = "Expected one Solana transaction signature.";
  requireValue(
    typeof signature === "string" &&
      signature.length >= 64 &&
      signature.length <= 88,
    error,
  );
  const sig = bs58.decodeUnsafe(signature);
  requireValue(
    sig?.length === 64 && sig.some(Boolean) && bs58.encode(sig) === signature,
    error,
  );
  requireValue(
    typeof message === "string" && message.length <= 1556,
    "Invalid Solana review message.",
  );
  return Uint8Array.of(
    1,
    ...sig,
    ...Uint8Array.from(atob(message), (c) => c.charCodeAt(0)),
  );
}

// The policy decoder has already checked a single instruction, static
// accounts only and a one-byte account count. Resolve RPC indices from the
// signed bytes, even if a wallet ordered equivalent keys differently.
function staticKeys(message, format) {
  const offset = format === "v0" ? 5 : 4;
  return Array.from({ length: message[offset - 1] }, (_, i) => {
    const start = offset + i * 32;
    return bs58.encode(message.subarray(start, start + 32));
  });
}

function balances(values, count) {
  requireValue(
    Array.isArray(values) &&
      values.length === count &&
      values.every((v) => Number.isSafeInteger(v) && v >= 0),
  );
  return values.map(BigInt);
}

const wrappedSol = "So11111111111111111111111111111111111111112";
const tokenError =
  "Unexpected Solana token account, authority, mint or amount.";

// Only raw token units enter the accounting. RPC UI amounts are floats and
// may be rounded. Unlike instruction amounts a balance may be zero.
function tokenBalances(entries, keys, expected) {
  requireValue(
    Array.isArray(entries) && entries.length === expected.size,
    tokenError,
  );
  const result = new Map();
  for (const entry of entries) {
    const index = entry?.accountIndex;
    const account = keys[index];
    const terms = expected.get(account);
    const { amount, decimals } = entry?.uiTokenAmount ?? {};
    requireValue(
      Number.isInteger(index) &&
        terms &&
        !result.has(account) &&
        entry.programId === TOKEN_PROGRAM_ID &&
        entry.owner === terms.owner &&
        entry.mint === terms.mint &&
        decimals === terms.decimals &&
        typeof amount === "string" &&
        /^(0|[1-9][0-9]{0,19})$/.test(amount) &&
        BigInt(amount) <= 0xffff_ffff_ffff_ffffn,
      tokenError,
    );
    result.set(account, BigInt(amount));
  }
  return result;
}

// A direct, classic-token CPMM swap must record exactly two TransferChecked
// CPIs under the reviewed instruction. Do not infer their authorities from
// the net account changes or accept additional token operations.
function checkSwapCpis(groups, keys, trade, amountOut) {
  const error = "Unexpected Raydium token movements.";
  requireValue(
    Array.isArray(groups) &&
      groups.length === 1 &&
      groups[0]?.index === 0 &&
      Array.isArray(groups[0].instructions) &&
      groups[0].instructions.length === 2,
    error,
  );
  function check(ix, accounts, amount, decimals) {
    const data = new Uint8Array(10);
    data[0] = 12; // classic SPL TransferChecked
    new DataView(data.buffer).setBigUint64(1, BigInt(amount), true);
    data[9] = decimals;
    requireValue(
      ix?.programIdIndex === keys.indexOf(TOKEN_PROGRAM_ID) &&
        ix.stackHeight === 2 &&
        Array.isArray(ix.accounts) &&
        ix.accounts.length === accounts.length &&
        accounts.every(
          (address, i) => ix.accounts[i] === keys.indexOf(address),
        ) &&
        ix.data === bs58.encode(data),
      error,
    );
  }
  const [input, output] = groups[0].instructions;
  check(
    input,
    [trade.source, trade.inputMint, trade.inputVault, trade.sender],
    trade.amountIn,
    trade.inputDecimals,
  );
  check(
    output,
    [trade.outputVault, trade.outputMint, trade.destination, trade.authority],
    amountOut,
    trade.outputDecimals,
  );
}

function tokenChanges(meta, keys, before, lamports, rows) {
  const expected = new Map(
    rows.map(([key, owner, mint, decimals]) => [
      key,
      { owner, mint, decimals },
    ]),
  );
  const pre = tokenBalances(meta.preTokenBalances, keys, expected);
  const post = tokenBalances(meta.postTokenBalances, keys, expected);
  const delta = (address) => post.get(address) - pre.get(address);
  // These instructions only use existing token accounts. Ordinary token
  // accounts keep their lamports. Wrapped SOL moves the same number of
  // lamports as tokens and must preserve a positive rent reserve.
  for (const [account, terms] of expected) {
    const index = keys.indexOf(account);
    requireValue(before[index] > 0n, tokenError);
    if (terms.mint !== wrappedSol) continue;
    requireValue(before[index] > pre.get(account), tokenError);
    lamports[index] = delta(account);
  }
  return delta;
}

function checkMovements(meta, transfer, keys, before, lamports) {
  const { sender, recipient, kind, source, destination } = transfer;
  if (kind !== "raydium-swap") {
    requireValue(
      meta.innerInstructions == null ||
        (Array.isArray(meta.innerInstructions) &&
          meta.innerInstructions.length === 0),
    );
  }
  if (kind === undefined) {
    // System transfer policy requires payer, recipient, System Program in order.
    const amount = BigInt(transfer.lamports);
    lamports[0] -= amount;
    lamports[1] = amount;
    return {
      kind: "sol-transfer",
      sender,
      recipient,
      lamports: transfer.lamports,
    };
  }
  if (kind === "spl-transfer") {
    const { mint, decimals, amount } = transfer;
    const delta = tokenChanges(meta, keys, before, lamports, [
      [source, sender, mint, decimals],
      [destination, recipient, mint, decimals],
    ]);
    requireValue(
      delta(source) === -BigInt(amount) &&
        delta(destination) === BigInt(amount),
      "Token balances disagree with the reviewed transfer.",
    );
    return {
      kind,
      sender,
      recipient,
      mint,
      decimals,
      source,
      destination,
      amount,
    };
  }
  requireValue(kind === "raydium-swap");
  const {
    inputMint,
    outputMint,
    inputDecimals,
    outputDecimals,
    inputVault,
    outputVault,
    authority,
    amountIn,
    minimumAmountOut,
    pool,
  } = transfer;
  const delta = tokenChanges(meta, keys, before, lamports, [
    [source, sender, inputMint, inputDecimals],
    [destination, sender, outputMint, outputDecimals],
    [inputVault, authority, inputMint, inputDecimals],
    [outputVault, authority, outputMint, outputDecimals],
  ]);
  const out = delta(destination);
  requireValue(
    delta(source) === -BigInt(amountIn) &&
      delta(inputVault) === BigInt(amountIn) &&
      out >= BigInt(minimumAmountOut) &&
      delta(outputVault) === -out,
    "Swap balances disagree with the reviewed input, output floor or vaults.",
  );
  checkSwapCpis(meta.innerInstructions, keys, transfer, out);
  return {
    kind,
    sender,
    pool,
    inputMint,
    outputMint,
    inputDecimals,
    outputDecimals,
    source,
    destination,
    inputVault,
    outputVault,
    amountIn,
    minimumAmountOut,
    amountOut: out.toString(),
  };
}

function checkAmounts(meta, transfer, keys) {
  const { fee, preBalances, postBalances } = meta;
  requireValue(Number.isSafeInteger(fee) && fee > 0);
  const before = balances(preBalances, keys.length);
  const after = balances(postBalances, keys.length);
  const lamports = keys.map(() => 0n);
  lamports[0] = -BigInt(fee);
  const details = checkMovements(meta, transfer, keys, before, lamports);
  requireValue(
    lamports.every((change, i) => after[i] - before[i] === change),
    "Balance changes disagree with the transfer or fee.",
  );
  return details;
}

// Both fixed v1 swap profiles sign a compute limit and use only static keys.
// Their callers verify the wire and approval separately, then reconcile the
// profile-specific token movements and inner calls against this same result.
export function checkV1SwapRecord(
  input,
  { signature, wire, firstSlot, lastSlot, computeUnitLimit, feeCap },
) {
  const { slot, version, transaction, meta } = executionRecord(
    input, { transactionId: signature }, false,
  );
  requireValue(
    version === 1 &&
      Number.isSafeInteger(slot) &&
      slot >= firstSlot &&
      slot <= lastSlot &&
      denseArray(transaction, 2) &&
      transaction[1] === "base64" &&
      transaction[0] === btoa(String.fromCharCode(...wire)),
    "Swap record differs from the signed V1 transaction or falls outside its approval window.",
  );
  requireValue(
    meta.err === null &&
      (!Object.hasOwn(meta, "status") || fields(meta.status, ["Ok"]).Ok === null) &&
      Number.isSafeInteger(meta.fee) &&
      meta.fee > 0 &&
      BigInt(meta.fee) <= feeCap,
    "Unconfirmed swap execution or network fee above the cap.",
  );
  if (Object.hasOwn(meta, "computeUnitsConsumed")) {
    const units = meta.computeUnitsConsumed;
    requireValue(
      units === null ||
        (Number.isSafeInteger(units) && units >= 0 && !Object.is(units, -0) &&
          units <= computeUnitLimit),
      "Invalid swap compute usage or signed limit exceeded.",
    );
  }
  if (Object.hasOwn(meta, "loadedAddresses")) {
    const { writable, readonly } = fields(meta.loadedAddresses, ["writable", "readonly"]);
    requireValue(denseArray(writable, 0) && denseArray(readonly, 0));
  }
  requireValue(meta.rewards == null || denseArray(meta.rewards, 0));
  return { slot, meta };
}

export function checkFinalizedRecord(confirmed, candidate, transfer, feeCap) {
  const { slot, version, transaction, meta } = confirmed;
  requireValue(Number.isSafeInteger(slot) && slot > 0);
  requireValue(
    version === (transfer.format === "v0" ? 0 : "legacy") &&
      Array.isArray(transaction) &&
      transaction.length === 2 &&
      transaction[1] === "base64" &&
      transaction[0] === btoa(String.fromCharCode(...candidate)),
    "The finalized transaction differs from the signed review.",
  );
  // Each supported transfer has one verified signature. An optional label
  // on the RPC result must identify those same 64 bytes.
  checkResult(confirmed, bs58.encode(candidate.subarray(1, 65)));
  requireValue(
    meta?.err === null &&
      (!Object.hasOwn(meta, "status") ||
        (meta.status?.Ok === null && Object.keys(meta.status).length === 1)),
    "Successful Solana execution could not be confirmed.",
  );
  // Both supported wire formats use only the signed static account list.
  if (Object.hasOwn(meta, "loadedAddresses")) {
    const loaded = meta.loadedAddresses;
    requireValue(
      Array.isArray(loaded?.writable) &&
        loaded.writable.length === 0 &&
        Array.isArray(loaded.readonly) &&
        loaded.readonly.length === 0,
      "Unexpected Solana lookup addresses.",
    );
  }
  const keys = staticKeys(candidate.subarray(65), transfer.format);
  const details = checkAmounts(meta, transfer, keys);
  if (feeCap !== undefined)
    requireValue(
      BigInt(meta.fee) <= feeCap,
      "Finalized network fee exceeds the wallet limit.",
    );
  return { details, slot, fee: meta.fee };
}
