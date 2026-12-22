/**
 * A Raydium CPMM pool on devnet, wired by hand with @solana/kit (no SDK).
 *
 * Raydium CPMM (constant product, "Standard" pools in the Raydium UI), devnet program
 * DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb. The one instruction we need:
 *
 *   swap_base_input(amount_in: u64, minimum_amount_out: u64)
 *   data     = 8fbe5adac41e33de ‖ amount_in u64 LE ‖ minimum_amount_out u64 LE
 *   accounts = payer (signer: owns the input account), authority, amm_config, pool_state (w),
 *              input_token_account (w), output_token_account (w), input_vault (w), output_vault (w),
 *              input_token_program, output_token_program, input_mint, output_mint, observation_state (w)
 *
 * Source: https://github.com/raydium-io/raydium-cp-swap (programs/cp-swap/src/instructions/swap_base_input.rs).
 */
import {
  AccountRole,
  address,
  getAddressDecoder,
  getAddressEncoder,
  getProgramDerivedAddress,
  type Address,
  type GetAccountInfoApi,
  type GetTokenAccountBalanceApi,
  type Instruction,
  type Rpc,
  type TransactionSigner,
} from "@solana/kit";

export const CPMM_PROGRAM_ID = address(
  "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb",
);
export const TOKEN_PROGRAM_ID = address(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
);
export const ATA_PROGRAM_ID = address(
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
);
export const SYSTEM_PROGRAM_ID = address("11111111111111111111111111111111");
/** Wrapped SOL: a token account of this mint holds lamports as tokens (SyncNative updates the amount). */
export const WSOL_MINT = address("So11111111111111111111111111111111111111112");

/** Recommended pools (checked on devnet 2026-12-10). Both: Raydium CPMM, wSOL against a test token, SPL Token, config 5MxLgy…. */
export const RECOMMENDED_POOLS = {
  /** wSOL / QAGRV (6 decimals), about 17,500 SOL deep. */
  qagrv: address("8czgyDbMEvpe3AuPYZDTCf6RAHDDXj26vxB6igoEPRUr"),
  /** wSOL / TTDG "Test Token Gold" (6 decimals), about 4,200 SOL deep. */
  ttdg: address("8qafQAbCZnzUuBkv5zBjxADpK8UHjSBpAJTK2nSmB5Z4"),
} as const;

export const SWAP_BASE_INPUT = Uint8Array.from([
  0x8f, 0xbe, 0x5a, 0xda, 0xc4, 0x1e, 0x33, 0xde,
]);

export interface CpmmPool {
  programId: Address;
  address: Address;
  ammConfig: Address;
  authority: Address;
  vault0: Address;
  vault1: Address;
  mint0: Address;
  mint1: Address;
  tokenProgram0: Address;
  tokenProgram1: Address;
  observation: Address;
  decimals0: number;
  decimals1: number;
  /** Bit flags; bit 2 (value 4) disables swaps. */
  status: number;
  openTime: bigint;
}

/** Decode a CPMM PoolState (637 bytes, Anchor). Offsets from states/pool.rs. */
export function decodeCpmmPool(
  programId: Address,
  poolAddress: Address,
  data: Uint8Array,
  authority: Address,
): CpmmPool {
  if (data.length < 381)
    throw new Error(`${poolAddress} is not a CPMM pool (${data.length} bytes)`);
  const ad = getAddressDecoder();
  const at = (o: number) => ad.decode(data.subarray(o, o + 32));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  return {
    programId,
    address: poolAddress,
    ammConfig: at(8),
    authority,
    vault0: at(72),
    vault1: at(104),
    mint0: at(168),
    mint1: at(200),
    tokenProgram0: at(232),
    tokenProgram1: at(264),
    observation: at(296),
    status: data[329]!,
    decimals0: data[331]!,
    decimals1: data[332]!,
    openTime: view.getBigUint64(373, true),
  };
}

/** The CPMM authority PDA that owns every vault: `["vault_and_lp_mint_auth_seed"]`. */
export async function cpmmAuthority(
  programId: Address = CPMM_PROGRAM_ID,
): Promise<Address> {
  const [pda] = await getProgramDerivedAddress({
    programAddress: programId,
    seeds: [new TextEncoder().encode("vault_and_lp_mint_auth_seed")],
  });
  return pda;
}

/** Read a pool from the chain. */
export async function fetchCpmmPool(
  rpc: Rpc<GetAccountInfoApi>,
  poolAddress: Address,
): Promise<CpmmPool> {
  const { value } = await rpc
    .getAccountInfo(poolAddress, {
      encoding: "base64",
      commitment: "confirmed",
    })
    .send();
  if (!value)
    throw new Error(`Pool ${poolAddress} does not exist on this cluster`);
  const data = Uint8Array.from(Buffer.from(value.data[0], "base64"));
  return decodeCpmmPool(
    value.owner,
    poolAddress,
    data,
    await cpmmAuthority(value.owner),
  );
}

// ── SPL Token and Associated Token Account, by hand ───────────────────

export async function findAta(
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Promise<Address> {
  const enc = getAddressEncoder();
  const [ata] = await getProgramDerivedAddress({
    programAddress: ATA_PROGRAM_ID,
    seeds: [enc.encode(owner), enc.encode(tokenProgram), enc.encode(mint)],
  });
  return ata;
}

/** ATA program `CreateIdempotent` (1): creates `ata` for `owner` if missing, paid by `funder`. */
export function createAtaIdempotent(
  funder: TransactionSigner,
  ata: Address,
  owner: Address,
  mint: Address,
  tokenProgram: Address = TOKEN_PROGRAM_ID,
): Instruction {
  return {
    programAddress: ATA_PROGRAM_ID,
    accounts: [
      {
        address: funder.address,
        role: AccountRole.WRITABLE_SIGNER,
        signer: funder,
      } as never,
      { address: ata, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY },
      { address: mint, role: AccountRole.READONLY },
      { address: SYSTEM_PROGRAM_ID, role: AccountRole.READONLY },
      { address: tokenProgram, role: AccountRole.READONLY },
    ],
    data: Uint8Array.of(1),
  };
}

/** Token `SyncNative` (17): set a wSOL account's token amount to its lamports above rent. */
export function syncNative(account: Address): Instruction {
  return {
    programAddress: TOKEN_PROGRAM_ID,
    accounts: [{ address: account, role: AccountRole.WRITABLE }],
    data: Uint8Array.of(17),
  };
}

/** Token `CloseAccount` (9): close `account` (owned by `owner`, which must sign), lamports to `destination`. */
export function closeAccount(
  account: Address,
  destination: Address,
  owner: Address,
): Instruction {
  return {
    programAddress: TOKEN_PROGRAM_ID,
    accounts: [
      { address: account, role: AccountRole.WRITABLE },
      { address: destination, role: AccountRole.WRITABLE },
      { address: owner, role: AccountRole.READONLY_SIGNER },
    ],
    data: Uint8Array.of(9),
  };
}

// ── The swap ──────────────────────────────────────────────────────────

/**
 * `swap_base_input` selling `amountIn` of `inputMint` for the pool's other mint. `owner` signs: inside a
 * Vector Passthrough it is the wallet (system PDA), and the Passthrough supplies its signature.
 */
export function getSwapBaseInputInstruction(params: {
  pool: CpmmPool;
  owner: Address;
  inputMint: Address;
  inputAccount: Address;
  outputAccount: Address;
  amountIn: bigint;
  minimumAmountOut: bigint;
}): Instruction {
  const { pool } = params;
  const zeroForOne = params.inputMint === pool.mint0;
  if (!zeroForOne && params.inputMint !== pool.mint1)
    throw new Error(`${params.inputMint} is not in pool ${pool.address}`);
  const data = new Uint8Array(24);
  data.set(SWAP_BASE_INPUT, 0);
  const view = new DataView(data.buffer);
  view.setBigUint64(8, params.amountIn, true);
  view.setBigUint64(16, params.minimumAmountOut, true);
  const [inVault, outVault, inProg, outProg, inMint, outMint] = zeroForOne
    ? [
        pool.vault0,
        pool.vault1,
        pool.tokenProgram0,
        pool.tokenProgram1,
        pool.mint0,
        pool.mint1,
      ]
    : [
        pool.vault1,
        pool.vault0,
        pool.tokenProgram1,
        pool.tokenProgram0,
        pool.mint1,
        pool.mint0,
      ];
  return {
    programAddress: pool.programId,
    accounts: [
      { address: params.owner, role: AccountRole.READONLY_SIGNER },
      { address: pool.authority, role: AccountRole.READONLY },
      { address: pool.ammConfig, role: AccountRole.READONLY },
      { address: pool.address, role: AccountRole.WRITABLE },
      { address: params.inputAccount, role: AccountRole.WRITABLE },
      { address: params.outputAccount, role: AccountRole.WRITABLE },
      { address: inVault, role: AccountRole.WRITABLE },
      { address: outVault, role: AccountRole.WRITABLE },
      { address: inProg, role: AccountRole.READONLY },
      { address: outProg, role: AccountRole.READONLY },
      { address: inMint, role: AccountRole.READONLY },
      { address: outMint, role: AccountRole.READONLY },
      { address: pool.observation, role: AccountRole.WRITABLE },
    ],
    data,
  };
}

/**
 * Quote with the constant-product formula from the vault balances and the config's trade fee, then take
 * `slippageBps` off. Good enough for a minimum: the program enforces the real maths.
 */
export async function quoteMinimumOut(
  rpc: Rpc<GetAccountInfoApi & GetTokenAccountBalanceApi>,
  pool: CpmmPool,
  inputMint: Address,
  amountIn: bigint,
  slippageBps = 500n,
): Promise<{ expectedOut: bigint; minimumOut: bigint }> {
  const zeroForOne = inputMint === pool.mint0;
  const bal = async (a: Address) =>
    BigInt(
      (await rpc.getTokenAccountBalance(a, { commitment: "confirmed" }).send())
        .value.amount,
    );
  const [reserveIn, reserveOut] = await Promise.all(
    zeroForOne
      ? [bal(pool.vault0), bal(pool.vault1)]
      : [bal(pool.vault1), bal(pool.vault0)],
  );
  const cfg = await rpc
    .getAccountInfo(pool.ammConfig, { encoding: "base64" })
    .send();
  const cfgData = cfg.value
    ? Uint8Array.from(Buffer.from(cfg.value.data[0], "base64"))
    : new Uint8Array(20);
  const tradeFeeRate = new DataView(
    cfgData.buffer,
    cfgData.byteOffset,
  ).getBigUint64(12, true); // parts per 1,000,000
  const inAfterFee =
    amountIn - (amountIn * tradeFeeRate + 999_999n) / 1_000_000n;
  const expectedOut = (inAfterFee * reserveOut) / (reserveIn + inAfterFee);
  return {
    expectedOut,
    minimumOut: (expectedOut * (10_000n - slippageBps)) / 10_000n,
  };
}
