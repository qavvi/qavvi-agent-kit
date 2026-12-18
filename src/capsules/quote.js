import bs58 from "bs58";
import { genesis, mainnetGenesis } from "./devnet-rpc.js";
import { createSwapMessage, normalizeSwapPolicy, reviewSwap } from "./swap.js";
import {
  checkMint,
  checkTokenAccount,
  readAccounts,
  TOKEN_PROGRAM_ID,
} from "./token.js";
import { address, amount, findPda, pda } from "./wire.js";

const ppm = 1_000_000n;
const maxAgeMs = 50_000;
const issued = new WeakSet();
const seed = (s) => new TextEncoder().encode(s);
const keyAt = (data, i) => bs58.encode(data.subarray(i, i + 32));
const u64 = (data, i) =>
  new DataView(data.buffer, data.byteOffset, data.byteLength).getBigUint64(
    i,
    true,
  );

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function raydiumData(account, program, length, prefix) {
  check(
    account.owner === program &&
      account.data.length === length &&
      prefix.every((v, i) => account.data[i] === v),
    "Invalid Raydium state for the selected pool.",
  );
  return account.data;
}

// Raydium cp-swap states/pool.rs, states/config.rs and curve/calculator.rs.
// Trade against effective reserves, excluding uncollected protocol, fund
// and creator fees. This profile accepts only classic SPL, no creator fee.
function reserve(vault, pool, side) {
  const fees = [341, 357, 397].reduce(
    (total, offset) => total + u64(pool, offset + side * 8),
    0n,
  );
  check(vault > fees, "Insufficient Raydium liquidity.");
  return vault - fees;
}

async function devnet(connection) {
  check(
    (await connection.getGenesisHash()) === genesis,
    "A Solana devnet connection is required.",
  );
}

// The initial quote can be obtained before the trader has either ATA. The
// second snapshot includes both trader accounts before requesting a signature.
async function price(connection, swap, rate, includeTrader) {
  const { program, inputMint, outputMint, authority, sender } = swap;
  const input = amount(swap.amountIn);
  const addresses = [
    swap.pool,
    swap.ammConfig,
    swap.observation,
    inputMint,
    outputMint,
    swap.inputVault,
    swap.outputVault,
    ...(includeTrader ? [swap.source, swap.destination] : []),
  ];
  // Both directions must issue the same public pool read. Restore the mint
  // and vault order locally before decoding the directional reserves.
  const query = includeTrader ? addresses : [...addresses].sort();
  const { slot, accounts: rows } = await readAccounts(connection, query);
  const accounts = includeTrader
    ? rows
    : addresses.map((key) => rows[query.indexOf(key)]);
  check(slot > 0, "Invalid pool snapshot slot.");
  const pool = raydiumData(
    accounts[0],
    program,
    637,
    [247, 237, 227, 245, 215, 195, 222, 70],
  );
  const config = raydiumData(
    accounts[1],
    program,
    236,
    [218, 244, 33, 104, 203, 203, 43, 111],
  );
  const oracle = raydiumData(
    accounts[2],
    program,
    4075,
    [122, 174, 197, 53, 129, 9, 165, 132],
  );
  const expected = findPda(
    [seed("amm_config"), Uint8Array.of(config[11], config[10])],
    program,
  );
  check(
    expected.address === swap.ammConfig &&
      expected.bump === config[8] &&
      u64(config, 12) === BigInt(rate) &&
      pool[390] === 0,
    "Unexpected Raydium fee or configuration.",
  );
  // Canonical token order is lexicographic by raw public key, regardless
  // of the trade direction or the token order claimed by the RPC.
  const a = bs58.decode(inputMint),
    b = bs58.decode(outputMint);
  const first = a.findIndex((byte, index) => byte !== b[index]);
  const side = a[first] < b[first] ? 0 : 1;
  check(
    keyAt(pool, 8) === swap.ammConfig &&
      keyAt(pool, 296) === swap.observation &&
      keyAt(oracle, 11) === swap.pool &&
      keyAt(pool, 72 + 32 * side) === swap.inputVault &&
      keyAt(pool, 104 - 32 * side) === swap.outputVault &&
      keyAt(pool, 168 + 32 * side) === inputMint &&
      keyAt(pool, 200 - 32 * side) === outputMint &&
      keyAt(pool, 232) === TOKEN_PROGRAM_ID &&
      keyAt(pool, 264) === TOKEN_PROGRAM_ID &&
      pool[328] ===
        findPda([seed("vault_and_lp_mint_auth_seed")], program).bump &&
      pool[331 + side] === swap.inputDecimals &&
      pool[332 - side] === swap.outputDecimals,
    "Pool state differs from the requested Raydium route.",
  );
  check(
    (pool[329] & 4) === 0 &&
      u64(pool, 373) <= BigInt(Math.floor(Date.now() / 1000)),
    "Raydium swaps are disabled or the pool is closed.",
  );
  checkMint(accounts[3], swap.inputDecimals);
  checkMint(accounts[4], swap.outputDecimals);
  const vaultIn = checkTokenAccount(accounts[5], {
    mint: inputMint,
    owner: authority,
    maxCredit: input,
  });
  const vaultOut = checkTokenAccount(accounts[6], {
    mint: outputMint,
    owner: authority,
  });
  const x = reserve(vaultIn, pool, side);
  const y = reserve(vaultOut, pool, 1 - side);
  // Raydium rounds the fee up and the constant product output down.
  const fee = (input * BigInt(rate) + ppm - 1n) / ppm;
  const net = input - fee;
  const output = (net * y) / (x + net);
  check(output > 0n, "Swap amount too small after fees.");
  if (includeTrader) {
    checkTokenAccount(accounts[7], {
      mint: inputMint,
      owner: sender,
      minAmount: input,
    });
    checkTokenAccount(accounts[8], {
      mint: outputMint,
      owner: sender,
      maxCredit: output,
    });
  }
  return { slot, fee, output, net, reserveIn: x };
}

// Shared unsigned price calculation. Only these seven public pool accounts
// are read. No trader account, blockhash or unsigned transaction is needed.
// Network selection comes from the calling SDK function, never the terms.
async function poolPrice(
  connection,
  terms,
  amountIn,
  slippageBps,
  feeRatePpm,
  network = genesis,
) {
  const expiresAt = Date.now() + maxAgeMs;
  check(
    Number.isInteger(slippageBps) && slippageBps >= 0 && slippageBps <= 500,
    "Use 0 to 500 basis points of slippage.",
  );
  check(
    Number.isInteger(feeRatePpm) && feeRatePpm >= 0 && feeRatePpm < 1_000_000,
    "Invalid Raydium fee rate.",
  );
  amount(amountIn);
  check(network === genesis || network === mainnetGenesis, "Unknown cluster.");
  const mainnet = network === mainnetGenesis;
  const program = mainnet
    ? "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"
    : "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
  const derive = (name, ...keys) =>
    pda([seed(name), ...keys.map((key) => bs58.decode(address(key)))], program);
  const { pool, inputMint, outputMint } = terms;
  const route = {
    ...terms,
    amountIn,
    program,
    authority: derive("vault_and_lp_mint_auth_seed"),
    observation: derive("observation", pool),
    inputVault: derive("pool_vault", pool, inputMint),
    outputVault: derive("pool_vault", pool, outputMint),
  };
  if (mainnet) {
    // The mainnet reference is one-way, so WSOL is always token 0.
    check(
      pool === derive("pool", terms.ammConfig, inputMint, outputMint),
      "Unexpected mainnet pool address.",
    );
    check(
      (await connection.getGenesisHash()) === mainnetGenesis,
      "A Solana mainnet connection is required.",
    );
  } else {
    await devnet(connection);
  }
  const { slot, fee, output, net, reserveIn } = await price(
    connection,
    route,
    feeRatePpm,
    false,
  );
  check(Date.now() < expiresAt, "Pool quote expired. Request a new quote.");
  // Round the minimum up so a small trade never exceeds the chosen slippage.
  return {
    slot,
    amountIn,
    slippageBps,
    expiresAt,
    expectedAmountOut: output.toString(),
    minimumAmountOut: (
      output -
      (output * BigInt(slippageBps)) / 10_000n
    ).toString(),
    feeAmount: fee.toString(),
    feeRatePpm,
    // Reserve impact before token rounding, excluding the input trade fee.
    ...(mainnet && {
      program,
      priceImpactBps: Number(
        (net * 10_000n + reserveIn + net - 1n) / (reserveIn + net),
      ),
    }),
  };
}

// A small, fixed reference pool. No routing service, wallet or third-party
// token list participates in a quote. This is not a best-execution search.
export const mainnetPool = "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4";
export const mainnetAmmConfig = "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP";
const mainnetTerms = Object.freeze({
  pool: mainnetPool,
  ammConfig: mainnetAmmConfig,
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  inputDecimals: 9,
  outputDecimals: 6,
});

// Only the fixed profile can select mainnet. In particular, a devnet caller
// cannot switch clusters through user-supplied quote parameters.
export async function getMainnetPoolQuote({ connection, amountIn, slippageBps }) {
  const estimate = await poolPrice(
    connection,
    mainnetTerms,
    amountIn,
    slippageBps,
    3000, // Raydium CPMM config 5
    mainnetGenesis,
  );
  return Object.freeze({
    network: "mainnet-beta",
    genesisHash: mainnetGenesis,
    ...mainnetTerms,
    ...estimate,
  });
}

// Fixed devnet market shared by the wallet-free preview and the MCP tool.
// Never take mints, fees, program IDs or a pool from an assistant.
export async function getDevnetPoolQuote({
  connection,
  direction,
  amountIn,
  slippageBps,
}) {
  check(
    direction === "WSOL-USDC" || direction === "USDC-WSOL",
    "Select a supported devnet pair.",
  );
  const wsol = "So11111111111111111111111111111111111111112";
  const usdc = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
  const forward = direction === "WSOL-USDC";
  const terms = {
    pool: "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi",
    ammConfig: "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy",
    inputMint: forward ? wsol : usdc,
    outputMint: forward ? usdc : wsol,
    inputDecimals: forward ? 9 : 6,
    outputDecimals: forward ? 6 : 9,
  };
  const quote = await poolPrice(connection, terms, amountIn, slippageBps, 2500);
  return Object.freeze({ direction, ...terms, ...quote });
}

export async function quoteDevnetSwap({
  connection,
  sender,
  pool,
  ammConfig,
  inputMint,
  outputMint,
  inputDecimals,
  outputDecimals,
  amountIn,
  targetAmountOut = "1",
  slippageBps,
  expectedFeeRatePpm = 2500,
}) {
  // Validate the trader and canonical pool before contacting the RPC.
  const template = normalizeSwapPolicy({
    kind: "raydium-swap",
    genesisHash: genesis,
    sender,
    pool,
    ammConfig,
    inputMint,
    outputMint,
    inputDecimals,
    outputDecimals,
    maxAmountIn: amountIn,
    minAmountOut: targetAmountOut,
  });
  const estimate = await poolPrice(
    connection,
    template,
    amountIn,
    slippageBps,
    expectedFeeRatePpm,
  );
  const { slot, expiresAt } = estimate;
  // A local price alert can be stale. Enforce the user's floor again on the
  // new snapshot, then bind the stricter floor to both policy and instruction.
  const target = BigInt(template.minAmountOut);
  if (BigInt(estimate.expectedAmountOut) < target) {
    throw Object.assign(new Error("The current quote is below your target."), {
      code: "QAVVI_TARGET_NOT_MET",
    });
  }
  const minimumAmountOut =
    target > BigInt(estimate.minimumAmountOut)
      ? template.minAmountOut
      : estimate.minimumAmountOut;
  const result = await connection.getLatestBlockhashAndContext({
    commitment: "confirmed",
    minContextSlot: slot,
  });
  const height = result?.value?.lastValidBlockHeight;
  const blockSlot = result?.context?.slot;
  check(
    Number.isSafeInteger(blockSlot) &&
      blockSlot >= slot &&
      blockSlot - slot <= 100 &&
      Number.isSafeInteger(height) &&
      height > 0 &&
      Date.now() < expiresAt,
    "Stale swap blockhash. Request a new quote.",
  );
  const recentBlockhash = address(result.value.blockhash);
  check(recentBlockhash !== genesis, "Invalid swap blockhash.");
  const policy = normalizeSwapPolicy({
    ...template,
    minAmountOut: minimumAmountOut,
  });
  const message = createSwapMessage({
    ...policy,
    amountIn,
    minimumAmountOut,
    recentBlockhash,
  });
  const quote = Object.freeze({
    ...estimate,
    minimumAmountOut,
    policy,
    message,
    swap: reviewSwap(message, policy),
    blockSlot,
    lastValidBlockHeight: height,
  });
  issued.add(quote);
  return quote;
}

function current(quote) {
  check(
    issued.has(quote) && Date.now() < quote.expiresAt,
    "Unknown or expired swap quote. Request a new quote.",
  );
  const expected = createSwapMessage(quote.swap);
  check(
    expected.length === quote.message.length &&
      expected.every((byte, i) => quote.message[i] === byte),
    "Swap bytes changed. Request a new quote.",
  );
}

export async function assertFreshDevnetQuote(quote, connection) {
  current(quote);
  await devnet(connection);
  const { slot, output } = await price(
    connection,
    quote.swap,
    quote.feeRatePpm,
    true,
  );
  check(
    slot >= quote.blockSlot && output >= BigInt(quote.minimumAmountOut),
    "The pool snapshot is stale or the swap no longer meets your minimum.",
  );
  const valid = await connection.isBlockhashValid(quote.swap.recentBlockhash, {
    commitment: "confirmed",
    minContextSlot: slot,
  });
  check(
    valid?.value === true &&
      Number.isSafeInteger(valid.context?.slot) &&
      valid.context.slot >= slot,
    "Stale or expired swap blockhash. Request a new quote.",
  );
  current(quote);
}
