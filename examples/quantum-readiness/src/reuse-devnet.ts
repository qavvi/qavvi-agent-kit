// Reuse the devnet tokens from Challenge 6 for the Challenge 3 deployment.
// Only this challenge's builder and Falcon wallet are involved.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { getSystemTransferInstruction } from "@quantum-ready/vector-kit";
import { builderAddress, client, commitment, execute, rpc } from "./devnet";
import { authorize, wallet } from "./vector-wallet";
import { assertPool, outputMint } from "./swap";
import {
  findAta,
  WSOL_MINT,
  RECOMMENDED_POOLS,
  fetchCpmmPool,
  quoteMinimumOut,
  createAtaIdempotent,
  closeAccount,
  getSwapBaseInputInstruction,
} from "./pool";
const label = "03-reuse";
assert(
  !existsSync("evidence/" + label + ".signed.json"),
  "Already signed. Check the public receipt.",
);
const payer = await client();
const signer = await wallet();
const owner = signer.ref.system;
const pool = await fetchCpmmPool(rpc, RECOMMENDED_POOLS.qagrv);
assertPool(pool);
const inputAccount = await findAta(owner, outputMint);
const outputAccount = await findAta(owner, WSOL_MINT);
const amountIn = 99_144n;
assert.equal(
  (await rpc.getTokenAccountBalance(inputAccount, { commitment }).send()).value
    .amount,
  String(amountIn),
);
assert.equal(
  (
    await rpc
      .getAccountInfo(outputAccount, { encoding: "base64", commitment })
      .send()
  ).value,
  null,
);
const { expectedOut, minimumOut } = await quoteMinimumOut(
  rpc,
  pool,
  outputMint,
  amountIn,
  100n,
);
assert(minimumOut >= 9_750_000n);
const returnLamports = 9_350_000n;
const rent = await rpc.getMinimumBalanceForRentExemption(0n).send();
assert(
  (await rpc.getBalance(owner, { commitment }).send()).value >=
    rent + returnLamports,
);
const before = (await rpc.getBalance(builderAddress, { commitment }).send())
  .value;
assert(before + returnLamports + minimumOut >= 31_200_000n);
console.log({
  owner,
  builderAddress,
  amountIn,
  expectedOut,
  minimumOut,
  before,
  returnLamports,
});
const plan = await authorize(
  payer,
  signer,
  [
    getSwapBaseInputInstruction({
      pool,
      owner,
      inputMint: outputMint,
      inputAccount,
      outputAccount,
      amountIn,
      minimumAmountOut: minimumOut,
    }),
    closeAccount(outputAccount, builderAddress, owner),
    getSystemTransferInstruction(owner, builderAddress, returnLamports),
  ],
  [createAtaIdempotent(payer, outputAccount, owner, WSOL_MINT)],
);
await execute(label, payer, plan.instructions);
if (process.argv.includes("--send")) {
  const after = (await rpc.getBalance(builderAddress, { commitment }).send())
    .value;
  assert(after >= before + minimumOut + returnLamports - 10_000n);
  console.log("Devnet deployment balance in lamports", after);
}
