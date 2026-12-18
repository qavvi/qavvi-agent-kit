import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { devnetRpc, genesis } from "./devnet-rpc.js";
import { createSwapMessage } from "./swap.js";
import { TOKEN_PROGRAM_ID } from "./token.js";
import { address, amount, fields, parseInstruction } from "./wire.js";

const vector = "74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv";
const sysvar = "Sysvar1nstructions1111111111111111111111111";
const wsol = "So11111111111111111111111111111111111111112";
const maxU64 = 0xffff_ffff_ffff_ffffn;
// V1 header, addresses, configuration, instruction headers, both payloads,
// then the Ed25519 signature. Extra data would change this fixed profile.
const wireLength = 42 + 16 * 32 + 8 + 8 + (2 + 1 + 8 + 2420) + (16 + 31) + 64;
const layout = "Expected a single Vector V1 Raydium swap.";
const movements = "Unexpected Raydium swap balances or token movements.";

function check(ok, reason = layout) {
  if (!ok) throw Error(reason);
}

function same(actual, expected) {
  return (
    actual.length === expected.length &&
    expected.every((value, i) => actual[i] === value)
  );
}

// SIMD-0385, restricted to one payer and a single ML-DSA-44 Advance
// followed by Passthrough. The caller separately verifies the Vector key,
// nonce and ML-DSA signature. The payer signs every byte before the trailer.
function readSigned(bytes, expected) {
  const { feePayer, signature, authority } = expected;
  const view = new DataView(bytes.buffer);
  // Eight writable and eight read-only addresses, no lookups.
  check(same(bytes.subarray(0, 4), [0x81, 1, 0, 8]));
  const mask = view.getUint32(4, true);
  check(mask === 12); // CU limit, loaded account data limit, zero priority
  check(bytes[40] === 2 && bytes[41] === 16);
  let offset = 42;
  function take(n) {
    check(offset + n <= bytes.length);
    const result = bytes.subarray(offset, offset + n);
    offset += n;
    return result;
  }
  const keys = Array.from({ length: 16 }, () => bs58.encode(take(32)));
  check(keys[0] === address(feePayer) && new Set(keys).size === 16);
  const units = view.getUint32(offset, true);
  check(units > 0 && units <= 1_400_000);
  offset += 4;
  const limit = view.getUint32(offset, true);
  check(limit > 0 && limit <= 64 * 1024 * 1024);
  offset += 4;

  // Two fixed instruction headers, then their account indices and data.
  const program = keys.indexOf(vector);
  const advanceSize = 1 + 8 + 2420;
  check(
    same(take(8), [
      program,
      2,
      advanceSize & 255,
      advanceSize >> 8,
      program,
      16,
      31,
      0,
    ]),
  );
  check(same(take(2), [keys.indexOf(authority), keys.indexOf(sysvar)]));
  check(take(1)[0] === 0);
  const validUntil = view.getBigUint64(offset, true);
  check(validUntil > 0n && validUntil <= BigInt(Number.MAX_SAFE_INTEGER));
  offset += 8;
  check(take(2420).some(Boolean));
  const indices = take(16);
  check(same(take(7), [1, 1, 0, 1, 13, 24, 0]));
  const data = take(24);
  check(offset + 64 === bytes.length);
  const payerSignature = bytes.subarray(offset);
  check(
    bs58.encode(payerSignature) === signature &&
      ed25519.verify(
        payerSignature,
        bytes.subarray(0, offset),
        bs58.decode(feePayer),
        {
          zip215: false,
        },
      ),
    "Expected the fee payer's signature on these V1 bytes.",
  );

  // Reuse the canonical CPMM account derivation and exact-input encoder.
  // The supplied pool must derive from the signed AMM config and mints.
  const ix = parseInstruction(
    createSwapMessage({
      sender: authority,
      genesisHash: genesis,
      pool: expected.pool,
      ammConfig: keys[indices[5]],
      inputMint: expected.inputMint,
      outputMint: expected.outputMint,
      amountIn: expected.amountIn,
      minimumAmountOut: expected.minimumAmountOut,
      recentBlockhash: bs58.encode(bytes.subarray(8, 40)),
    }),
  );
  const accounts = ix.accounts.map((k) => k.address);
  const path = [sysvar, authority, ix.program, ...accounts];
  const writable = new Set(keys.slice(0, 8));
  check(
    new Set([feePayer, vector, ...path]).size === keys.length &&
      same(
        indices,
        path.map((key) => keys.indexOf(key)),
      ) &&
      ix.accounts.every((k) => k.writable === writable.has(k.address)) &&
      same(data, ix.data) &&
      expected.source === accounts[4] &&
      expected.destination === accounts[5] &&
      expected.inputVault === accounts[6] &&
      expected.outputVault === accounts[7],
  );
  return { keys, validUntil, accounts, data, raydium: ix.program };
}

function checkCalls(groups, path, expected, out, instructionIndex) {
  const { keys, raydium, data, accounts } = path;
  const calls = groups?.[0]?.instructions;
  check(
    Array.isArray(groups) &&
      groups.length === 1 &&
      groups[0]?.index === instructionIndex &&
      Array.isArray(calls) &&
      calls.length === 3,
    movements,
  );
  function call(ix, program, depth, addresses, payload) {
    check(
      ix?.programIdIndex === keys.indexOf(program) &&
        ix.stackHeight === depth &&
        Array.isArray(ix.accounts) &&
        same(
          ix.accounts,
          addresses.map((key) => keys.indexOf(key)),
        ) &&
        ix.data === bs58.encode(payload),
      movements,
    );
  }
  function transfer(ix, addresses, value, decimals) {
    const payload = new Uint8Array(10);
    payload[0] = 12; // SPL TransferChecked
    new DataView(payload.buffer).setBigUint64(1, value, true);
    payload[9] = decimals;
    call(ix, TOKEN_PROGRAM_ID, 3, addresses, payload);
  }
  const {
    source,
    inputMint,
    inputVault,
    authority,
    amountIn,
    inputDecimals,
    outputVault,
    outputMint,
    destination,
    outputDecimals,
  } = expected;
  call(calls[0], raydium, 2, accounts, data);
  transfer(
    calls[1],
    [source, inputMint, inputVault, authority],
    BigInt(amountIn),
    inputDecimals,
  );
  transfer(
    calls[2],
    [outputVault, outputMint, destination, accounts[1]],
    out,
    outputDecimals,
  );
}

// Internal accounting shared by the two fixed swap profiles. The caller
// verifies the outer instruction, account order and signatures separately.
export function checkRaydiumBalances(meta, path, expected, instructionIndex = 1) {
  const { keys, accounts } = path;
  const {
    source,
    destination,
    authority,
    inputVault,
    outputVault,
    inputMint,
    outputMint,
    inputDecimals,
    outputDecimals,
    amountIn,
    minimumAmountOut,
  } = expected;
  const assets = new Map([
    [source, [authority, inputMint, inputDecimals]],
    [destination, [authority, outputMint, outputDecimals]],
    [inputVault, [accounts[1], inputMint, inputDecimals]],
    [outputVault, [accounts[1], outputMint, outputDecimals]],
  ]);
  function tokens(rows) {
    check(Array.isArray(rows) && rows.length === assets.size, movements);
    const values = new Map();
    for (const row of rows) {
      const i = row?.accountIndex;
      check(
        Number.isInteger(i) && assets.has(keys[i]) && !values.has(i),
        movements,
      );
      const [owner, mint, decimals] = assets.get(keys[i]);
      const raw = row.uiTokenAmount?.amount;
      check(
        row.programId === TOKEN_PROGRAM_ID &&
          row.owner === owner &&
          row.mint === mint &&
          row.uiTokenAmount?.decimals === decimals &&
          typeof raw === "string" &&
          /^(0|[1-9][0-9]{0,19})$/.test(raw) &&
          BigInt(raw) <= maxU64,
        movements,
      );
      values.set(i, BigInt(raw));
    }
    return values;
  }
  const before = tokens(meta.preTokenBalances);
  const after = tokens(meta.postTokenBalances);
  const delta = (key) => {
    const i = keys.indexOf(key);
    return after.get(i) - before.get(i);
  };
  const output = delta(destination);
  check(
    delta(source) === -BigInt(amountIn) &&
      delta(inputVault) === BigInt(amountIn) &&
      output >= BigInt(minimumAmountOut) &&
      delta(outputVault) === -output,
    movements,
  );

  // Only the fee payer and wrapped SOL token accounts may change lamports.
  for (const balances of [meta.preBalances, meta.postBalances]) {
    check(
      Array.isArray(balances) &&
        balances.length === keys.length &&
        balances.every((value) => Number.isSafeInteger(value) && value >= 0),
      movements,
    );
  }
  keys.forEach((key, i) => {
    const pre = BigInt(meta.preBalances[i]);
    const post = BigInt(meta.postBalances[i]);
    if (assets.has(key)) check(pre > 0n, movements);
    let change = i === 0 ? -BigInt(meta.fee) : 0n;
    if (assets.get(key)?.[1] === wsol) {
      check(pre > before.get(i), movements);
      change = delta(key);
    }
    check(post - pre === change, movements);
  });
  checkCalls(meta.innerInstructions, path, expected, output, instructionIndex);
  return output.toString();
}

// Settlement only. No authorization, signing, simulation or submission.
export async function verifyDevnetPqSwapSettlement({
  signedTransaction,
  maxFeeLamports,
  fetch: fetcher = globalThis.fetch,
  ...terms
}) {
  const expected = fields(terms, [
    "signature",
    "feePayer",
    "authority",
    "pool",
    "inputMint",
    "outputMint",
    "source",
    "destination",
    "inputVault",
    "outputVault",
    "inputDecimals",
    "outputDecimals",
    "amountIn",
    "minimumAmountOut",
  ]);
  for (const [mint, decimals] of [
    [expected.inputMint, expected.inputDecimals],
    [expected.outputMint, expected.outputDecimals],
  ]) {
    check(
      Number.isInteger(decimals) &&
        decimals >= 0 &&
        decimals <= 255 &&
        !Object.is(decimals, -0) &&
        (mint !== wsol || decimals === 9),
    );
  }
  const cap = amount(maxFeeLamports);
  check(
    signedTransaction instanceof Uint8Array &&
      signedTransaction.length === wireLength,
  );
  const signed = new Uint8Array(signedTransaction);
  const path = readSigned(signed, expected);
  check(
    (await devnetRpc(fetcher, "getGenesisHash", [])) === genesis,
    "Wrong Solana network.",
  );
  const record = await devnetRpc(fetcher, "getTransaction", [
    expected.signature,
    {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 1,
    },
  ]);
  if (record === null) {
    const pending = Error("No finalized devnet transaction found.");
    pending.code = "QAVVI_NOT_FINALIZED";
    throw pending;
  }
  const { slot, version, transaction, meta } = record;
  check(
    Number.isSafeInteger(slot) &&
      slot > 0 &&
      BigInt(slot) <= path.validUntil &&
      version === 1 &&
      Array.isArray(transaction) &&
      transaction.length === 2 &&
      transaction[1] === "base64" &&
      transaction[0] === btoa(String.fromCharCode(...signed)),
    "Finalized swap differs from the signed V1 transaction or exceeded its expiry.",
  );
  check(
    meta?.err === null &&
      (!Object.hasOwn(meta, "status") ||
        (meta.status?.Ok === null && Object.keys(meta.status).length === 1)) &&
      Number.isSafeInteger(meta.fee) &&
      meta.fee > 0 &&
      BigInt(meta.fee) <= cap,
    "Unconfirmed execution or network fee above the cap.",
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
  const amountOut = checkRaydiumBalances(meta, path, expected);
  return Object.freeze({
    kind: "raydium-swap",
    network: "devnet",
    ...expected,
    slot,
    fee: meta.fee,
    amountOut,
  });
}
