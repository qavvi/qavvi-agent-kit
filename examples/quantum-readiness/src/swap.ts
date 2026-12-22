import { address, type Address, type KeyPairSigner } from "@solana/kit";
import { getSystemTransferInstruction } from "@quantum-ready/vector-kit";
import { rpc, client, execute, commitment } from "./devnet";
import { authorize, wallet } from "./vector-wallet";
import {
  findAta,
  WSOL_MINT,
  RECOMMENDED_POOLS,
  TOKEN_PROGRAM_ID,
  CPMM_PROGRAM_ID,
  fetchCpmmPool,
  quoteMinimumOut,
  createAtaIdempotent,
  syncNative,
  closeAccount,
  getSwapBaseInputInstruction,
  type CpmmPool,
} from "./pool";

export const outputMint = address(
  "87Jbyo23bymo9nD9NrocFPWhjJANps77dpwtkzFQ5tU8",
);
const amountIn = 10_000_000n;
export function assertPool(pool: CpmmPool) {
  const mints = [pool.mint0, pool.mint1];
  if (
    pool.address !== RECOMMENDED_POOLS.qagrv ||
    pool.programId !== CPMM_PROGRAM_ID ||
    !mints.includes(WSOL_MINT) ||
    !mints.includes(outputMint) ||
    pool.tokenProgram0 !== TOKEN_PROGRAM_ID ||
    pool.tokenProgram1 !== TOKEN_PROGRAM_ID ||
    (pool.mint0 === WSOL_MINT ? pool.decimals1 : pool.decimals0) !== 6 ||
    (pool.status & 4) !== 0 ||
    pool.openTime > BigInt(Math.floor(Date.now() / 1000))
  )
    throw new Error("Unexpected or disabled devnet pool");
}
export async function swapPlan(
  payer: KeyPairSigner,
  owner: Address,
  pool: CpmmPool,
  minimumOut: bigint,
) {
  assertPool(pool);
  if (minimumOut < 1000n)
    throw new Error("Quote below the required 0.001 QAGRV");
  const inputAccount = await findAta(owner, WSOL_MINT);
  const outputAccount = await findAta(owner, outputMint);
  const pre = [
    createAtaIdempotent(payer, inputAccount, owner, WSOL_MINT),
    createAtaIdempotent(payer, outputAccount, owner, outputMint),
  ];
  const inner = [
    getSystemTransferInstruction(owner, inputAccount, amountIn),
    syncNative(inputAccount),
    getSwapBaseInputInstruction({
      pool,
      owner,
      inputMint: WSOL_MINT,
      inputAccount,
      outputAccount,
      amountIn,
      minimumAmountOut: minimumOut,
    }),
    closeAccount(inputAccount, owner, owner),
  ];
  return { pre, inner, inputAccount, outputAccount };
}
if (import.meta.main) {
  const payer = await client();
  const signer = await wallet();
  const owner = signer.ref.system;
  const pool = await fetchCpmmPool(rpc, RECOMMENDED_POOLS.qagrv);
  assertPool(pool);
  const { expectedOut, minimumOut } = await quoteMinimumOut(
    rpc,
    pool,
    WSOL_MINT,
    amountIn,
    100n,
  );
  console.log("Devnet trade in base units", {
    amountIn,
    expectedOut,
    minimumOut,
  });
  const plan = await swapPlan(payer, owner, pool, minimumOut);
  const prior = (
    await rpc
      .getMultipleAccounts([plan.inputAccount, plan.outputAccount], {
        commitment,
        encoding: "base64",
      })
      .send()
  ).value;
  if (prior.some(Boolean))
    throw new Error("Check existing token accounts before a first swap");
  const tx = await authorize(payer, signer, plan.inner, plan.pre);
  await execute("06-swap", payer, tx.instructions);
  if (process.argv.includes("--send")) {
    const balance = (
      await rpc
        .getTokenAccountBalance(plan.outputAccount, { commitment })
        .send()
    ).value;
    console.log("Wallet received", balance.uiAmountString, "QAGRV");
    if (BigInt(balance.amount) < minimumOut)
      throw new Error("Balance mismatch, check transaction");
  }
}
