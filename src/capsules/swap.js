import bs58 from "bs58";
import {
  address,
  amount,
  fields,
  encodeInstruction,
  parseInstruction,
  pda,
  findPda,
} from "./wire.js";
import {
  associatedTokenAddress,
  TOKEN_PROGRAM_ID,
  readAccounts,
  checkMint,
  checkTokenAccount,
} from "./token.js";

// Raydium CPMM SwapBaseInput. Program and account definitions:
// https://github.com/raydium-io/raydium-idl/blob/master/raydium_cpmm/raydium_cp_swap.json
// https://github.com/raydium-io/raydium-cp-swap/tree/master/programs/cp-swap/src
const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const devnet = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const programs = new Map([
  [mainnet, "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"],
  [devnet, "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb"],
]);
const wrappedSol = "So11111111111111111111111111111111111111112";
const swapTag = [143, 190, 90, 218, 196, 30, 51, 222];
const utf8 = new TextEncoder();
const bytes = (value) => bs58.decode(address(value));
const startsWith = (data, tag) => tag.every((b, i) => data[i] === b);
const pick = (data, offset) => bs58.encode(data.subarray(offset, offset + 32));
function check(ok, message) {
  if (!ok) throw Error(message);
}
function ordered(input, output) {
  const x = bytes(input),
    y = bytes(output);
  const first = x.findIndex((b, i) => b !== y[i]);
  check(first >= 0, "Swap mints must differ.");
  return x[first] < y[first];
}

// Support canonical pools only. Mint ordering in the pool is lexicographic
// by raw key bytes. Instruction account order follows the trade direction.
function route({
  genesisHash,
  sender,
  pool,
  ammConfig,
  inputMint,
  outputMint,
}) {
  const program = programs.get(genesisHash);
  check(program, "Unsupported Raydium cluster.");
  address(sender);
  const derive = (name, ...values) =>
    pda([utf8.encode(name), ...values.map(bytes)], program);
  const mints = ordered(inputMint, outputMint)
    ? [inputMint, outputMint]
    : [outputMint, inputMint];
  check(
    pool === derive("pool", ammConfig, ...mints),
    "Expected the canonical Raydium pool for these mints and config.",
  );
  const authority = findPda(
    [utf8.encode("vault_and_lp_mint_auth_seed")],
    program,
  );
  const path = {
    program,
    authority: authority.address,
    source: associatedTokenAddress(sender, inputMint),
    destination: associatedTokenAddress(sender, outputMint),
    inputVault: derive("pool_vault", pool, inputMint),
    outputVault: derive("pool_vault", pool, outputMint),
    observation: derive("observation", pool),
  };
  const keys = [
    sender,
    pool,
    ammConfig,
    inputMint,
    outputMint,
    TOKEN_PROGRAM_ID,
    ...Object.values(path),
  ];
  check(new Set(keys).size === keys.length, "Swap accounts must be distinct.");
  return { path, authorityBump: authority.bump };
}

function checkedPolicy(value) {
  const policy = fields(value, [
    "kind",
    "genesisHash",
    "sender",
    "pool",
    "ammConfig",
    "inputMint",
    "outputMint",
    "inputDecimals",
    "outputDecimals",
    "maxAmountIn",
    "minAmountOut",
  ]);
  check(policy.kind === "raydium-swap", "Expected a Raydium swap policy.");
  for (const [mint, decimals] of [
    [policy.inputMint, policy.inputDecimals],
    [policy.outputMint, policy.outputDecimals],
  ]) {
    check(
      Number.isInteger(decimals) &&
        decimals >= 0 &&
        decimals <= 255 &&
        !Object.is(decimals, -0) &&
        (mint !== wrappedSol || decimals === 9),
      "Invalid swap mint decimals.",
    );
  }
  amount(policy.maxAmountIn);
  amount(policy.minAmountOut);
  return { policy: Object.freeze(policy), ...route(policy) };
}

export function normalizeSwapPolicy(value) {
  return checkedPolicy(value).policy;
}

function swapAccounts(
  { sender, pool, ammConfig, inputMint, outputMint },
  path,
) {
  const meta = (address, writable = false, signer = false) => ({
    address,
    writable,
    signer,
  });
  return [
    meta(sender, true, true),
    meta(path.authority),
    meta(ammConfig),
    meta(pool, true),
    meta(path.source, true),
    meta(path.destination, true),
    meta(path.inputVault, true),
    meta(path.outputVault, true),
    meta(TOKEN_PROGRAM_ID),
    meta(TOKEN_PROGRAM_ID),
    meta(inputMint),
    meta(outputMint),
    meta(path.observation, true),
  ];
}

export function createSwapMessage({
  sender,
  genesisHash,
  pool,
  ammConfig,
  inputMint,
  outputMint,
  format = "legacy",
  recentBlockhash,
  amountIn,
  minimumAmountOut,
}) {
  const terms = { sender, genesisHash, pool, ammConfig, inputMint, outputMint };
  const { path } = route(terms);
  const data = new Uint8Array(24);
  data.set(swapTag);
  const view = new DataView(data.buffer);
  view.setBigUint64(8, amount(amountIn), true);
  view.setBigUint64(16, amount(minimumAmountOut), true);
  return encodeInstruction({
    sender,
    format,
    recentBlockhash,
    program: path.program,
    accounts: swapAccounts(terms, path),
    data,
  });
}

export function reviewSwap(message, policy) {
  const { policy: trusted, path } = checkedPolicy(policy);
  const { sender, format, recentBlockhash, program, accounts, data } =
    parseInstruction(message);
  check(
    sender === trusted.sender &&
      program === path.program &&
      data.length === 24 &&
      startsWith(data, swapTag),
    "Expected a Raydium CPMM exact-input swap.",
  );
  const expected = swapAccounts(trusted, path);
  check(
    accounts.length === expected.length &&
      expected.every(
        (account, i) =>
          account.address === accounts[i].address &&
          account.writable === accounts[i].writable &&
          account.signer === accounts[i].signer,
      ),
    "Unexpected swap accounts or permissions.",
  );
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const input = view.getBigUint64(8, true);
  const floor = view.getBigUint64(16, true);
  const { maxAmountIn, minAmountOut, ...terms } = trusted;
  check(
    input > 0n && input <= BigInt(maxAmountIn),
    "Swap input exceeds policy or is zero.",
  );
  check(
    floor >= BigInt(minAmountOut),
    "Swap output floor below policy minimum.",
  );
  return Object.freeze({
    ...terms,
    ...path,
    format,
    recentBlockhash,
    amountIn: input.toString(),
    minimumAmountOut: floor.toString(),
  });
}

function state(info, program, size, discriminator) {
  check(
    info.owner === program &&
      info.data.length === size &&
      startsWith(info.data, discriminator),
    "Invalid Raydium account owner, layout or discriminator.",
  );
  return info.data;
}

// Check a single confirmed snapshot. PoolState uses a packed layout with
// ten 32-byte keys after the 8-byte Anchor discriminator.
export async function assertSwapAccounts(transfer, connection) {
  const {
    pool,
    ammConfig,
    sender,
    inputMint,
    outputMint,
    inputDecimals,
    outputDecimals,
    amountIn,
    minimumAmountOut,
  } = transfer;
  const { path, authorityBump } = route(transfer);
  check(
    Object.entries(path).every(([key, value]) => transfer[key] === value),
    "Swap route changed.",
  );
  const {
    program,
    authority,
    source,
    destination,
    inputVault,
    outputVault,
    observation,
  } = path;
  const input = amount(amountIn),
    floor = amount(minimumAmountOut);
  const {
    slot,
    accounts: [
      poolInfo,
      configInfo,
      observationInfo,
      mintIn,
      mintOut,
      userIn,
      userOut,
      vaultIn,
      vaultOut,
    ],
  } = await readAccounts(connection, [
    pool,
    ammConfig,
    observation,
    inputMint,
    outputMint,
    source,
    destination,
    inputVault,
    outputVault,
  ]);
  const config = state(
    configInfo,
    program,
    236,
    [218, 244, 33, 104, 203, 203, 43, 111],
  );
  // Anchor stores index as little-endian. The address seed is big-endian.
  const configPda = findPda(
    [utf8.encode("amm_config"), Uint8Array.of(config[11], config[10])],
    program,
  );
  check(
    ammConfig === configPda.address && config[8] === configPda.bump,
    "Unexpected Raydium fee configuration.",
  );
  const oracle = state(
    observationInfo,
    program,
    4075,
    [122, 174, 197, 53, 129, 9, 165, 132],
  );
  check(
    pick(oracle, 11) === pool,
    "Raydium observation belongs to a different pool.",
  );
  const account = state(
    poolInfo,
    program,
    637,
    [247, 237, 227, 245, 215, 195, 222, 70],
  );
  const forward = ordered(inputMint, outputMint);
  const view = new DataView(
    account.buffer,
    account.byteOffset,
    account.byteLength,
  );
  check(
    pick(account, 8) === ammConfig &&
      pick(account, 296) === observation &&
      pick(account, forward ? 72 : 104) === inputVault &&
      pick(account, forward ? 104 : 72) === outputVault &&
      pick(account, forward ? 168 : 200) === inputMint &&
      pick(account, forward ? 200 : 168) === outputMint &&
      pick(account, 232) === TOKEN_PROGRAM_ID &&
      pick(account, 264) === TOKEN_PROGRAM_ID &&
      account[forward ? 331 : 332] === inputDecimals &&
      account[forward ? 332 : 331] === outputDecimals &&
      account[328] === authorityBump,
    "Pool state differs from the approved route.",
  );
  check(
    (account[329] & 4) === 0 &&
      view.getBigUint64(373, true) <= BigInt(Math.floor(Date.now() / 1000)),
    "Pool swaps disabled or pool not yet open.",
  );
  checkMint(mintIn, inputDecimals);
  checkMint(mintOut, outputDecimals);
  checkTokenAccount(userIn, {
    mint: inputMint,
    owner: sender,
    minAmount: input,
  });
  checkTokenAccount(userOut, {
    mint: outputMint,
    owner: sender,
    maxCredit: floor,
  });
  checkTokenAccount(vaultIn, {
    mint: inputMint,
    owner: authority,
    maxCredit: input,
  });
  checkTokenAccount(vaultOut, {
    mint: outputMint,
    owner: authority,
    minAmount: floor,
  });
  return slot;
}
