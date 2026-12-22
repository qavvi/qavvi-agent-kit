// Offline test vector generator. No live wallets or signing files. Every run
// creates fresh throwaway keys in memory and uses an invalid blockhash.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import bs58 from "bs58";
import * as v from "../../../examples/quantum-readiness/vendor/vector-kit/src/index.ts";
import * as p from "../../../examples/quantum-readiness/src/pool.ts";
import {
  smartExecuteSync,
  vaultAddress,
} from "../../../examples/quantum-readiness/src/squads.ts";

const require = createRequire(
  new URL("../../../examples/quantum-readiness/package.json", import.meta.url),
);
const { generateKeyPairSigner } = require("@solana/kit");
const payer = await generateKeyPairSigner();
const feePayer = payer.address;
const randomAddress = () => bs58.encode(randomBytes(32));
const fKey = { scheme: "falcon512", keypair: v.falcon512Keygen() };
const x = v.xmssKeygen();
const xKey = { scheme: "xmss", identity: x.publicKey, signer: x.signer };
const mKey = { scheme: "mldsa44", keypair: v.mldsa44Keygen() };
const [f, xRef] = await Promise.all([
  v.vectorRefFor(fKey),
  v.vectorRefFor(xKey),
]);
const m = await v.vectorRefAt(xRef.vector, mKey.scheme, mKey.keypair.publicKey);
const pin = (scheme, ref, key) => ({
  vector: ref.vector,
  scheme,
  publicKeyBase64: Buffer.from(v.vectorKeyIdentity(key)).toString("base64"),
  previousNonce: randomAddress(),
});
const state = {
  falcon: pin("Falcon-512", f, fKey),
  xmss: { ...pin("XMSS", xRef, xKey), minimumLeaf: x.nextLeaf },
  replacement: pin("ML-DSA-44", m, mKey),
};
const owner = f.system;
const swap = JSON.parse(
  readFileSync(new URL("../vector/06-swap-policy.json", import.meta.url)),
);
Object.assign(swap, { feePayer, wallet: owner });
const settings = randomAddress();
const vault = await vaultAddress("smart", settings, 0);
const rotation = {
  feePayer,
  settings,
  vault,
  before: { recipient: randomAddress(), lamports: "1130000" },
  after: { recipient: randomAddress(), lamports: "700000" },
};
const transaction = async (signers, inner, pre = [], tail = []) => {
  const passthrough = v.getPassthroughInstruction(
    v.VECTOR_PROGRAM_ID,
    signers.map((s) =>
      v.passthroughSigner(s.ref, signers.length !== 1 || s.ref === f),
    ),
    inner,
  );
  const post = [passthrough, ...tail];
  const { instructions, message } = v.signAdvanceInstructions({
    signers,
    pre,
    post,
    feePayer,
    validUntil: 100n,
  });
  const tx = await v.signV1Transaction({
    feePayer: payer,
    lifetime: v.PLACEHOLDER_LIFETIME,
    instructions: [...pre, ...instructions, ...post],
  });
  return {
    record: { transaction: [v.wireTransactionBase64(tx), "base64"] },
    message,
  };
};
const inputAccount = await p.findAta(owner, p.WSOL_MINT);
const outputAccount = await p.findAta(owner, swap.outputMint);
const amountIn = BigInt(swap.maxInputLamports);
const trade = await transaction(
  [{ ref: f, key: fKey, nonce: bs58.decode(state.falcon.previousNonce) }],
  [
    v.getSystemTransferInstruction(owner, inputAccount, amountIn),
    p.syncNative(inputAccount),
    p.getSwapBaseInputInstruction({
      pool: {
        programId: p.CPMM_PROGRAM_ID,
        authority: await p.cpmmAuthority(),
        ammConfig: swap.config,
        address: swap.pool,
        vault0: swap.inputVault,
        vault1: swap.outputVault,
        mint0: p.WSOL_MINT,
        mint1: swap.outputMint,
        tokenProgram0: p.TOKEN_PROGRAM_ID,
        tokenProgram1: p.TOKEN_PROGRAM_ID,
        observation: swap.observation,
      },
      owner,
      inputMint: p.WSOL_MINT,
      inputAccount,
      outputAccount,
      amountIn,
      minimumAmountOut: BigInt(swap.minOutputUnits),
    }),
    p.closeAccount(inputAccount, owner, owner),
  ],
  [
    p.createAtaIdempotent(payer, inputAccount, owner, p.WSOL_MINT),
    p.createAtaIdempotent(payer, outputAccount, owner, swap.outputMint),
  ],
);
const payment = async (intent) =>
  smartExecuteSync({
    settings,
    signers: [owner, xRef.system],
    instructions: [
      v.getSystemTransferInstruction(
        vault,
        intent.recipient,
        BigInt(intent.lamports),
      ),
    ],
  });
const xmss = (nonce) => ({
  ref: xRef,
  key: xKey,
  nonce,
  nextKey: v.xmssNextKey(x.publicKey, x.nextLeaf + 1),
});
const before = await transaction(
  [
    { ref: f, key: fKey, nonce: trade.message },
    xmss(bs58.decode(state.xmss.previousNonce)),
  ],
  [await payment(rotation.before)],
);
const [migrate, ...later] = v.getMigrateInstructions(m, payer);
const change = await transaction([xmss(before.message)], [migrate], [], later);
const after = await transaction(
  [
    { ref: f, key: fKey, nonce: before.message },
    { ref: m, key: mKey, nonce: bs58.decode(state.replacement.previousNonce) },
  ],
  [await payment(rotation.after)],
);
for (const [name, record] of Object.entries({
  state,
  policy: { swap, rotation },
  swap: trade.record,
  before: before.record,
  change: change.record,
  after: after.record,
})) {
  writeFileSync(
    new URL(name + ".json", import.meta.url),
    JSON.stringify(record, null, 2) + "\n",
    { flag: "wx" },
  );
}
