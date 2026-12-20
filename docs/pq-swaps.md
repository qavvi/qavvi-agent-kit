# Verify a post-quantum swap on Solana devnet

The [finalized Raydium transaction](https://explorer.solana.com/tx/5LsZ8yMzYQd2ATvfKGVyVejU62CWp8YCAcYhHKLeiZcbh2Wy2hMy5ja1UkBjA4jgC8y7U878nAUpuLKDgXUmtkQf?cluster=devnet) spent 0.0005 test WSOL. The signed minimum was 0.001886 test USDC and the wallet received 0.001905. The network charged 0.000005 test SOL for the swap. Account registration and token account setup were separate transactions.

This experiment uses Solana transaction v1 and the [Vector deployment identified by Solana Keychain](https://github.com/solana-foundation/solana-keychain/blob/afb8d3ab91ba9dc07371bb08182b1555c1b3665c/typescript/packages/vector/src/program.ts). Vector verifies the ML-DSA-44 signature on-chain and authorizes the swap from its program-derived account. A separate Ed25519 account signs the outer transaction and pays the fee. Solana programs, the fee payer and network consensus have their own security assumptions. The ordinary Moss wallet swap still uses Ed25519.

## Reproduce the check

Use Node.js 24 or later in an empty project. Install [`@qavvi/capsules` from npm](https://www.npmjs.com/package/@qavvi/capsules) or [verify a direct download](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/solana-capsules.md#verify-an-sdk-archive).

```sh
npm install @qavvi/capsules
npx --no-install qavvi-verify-pq-swap
npx --no-install qavvi-verify-pq-swap --settlement
```

The first check works offline. It verifies both signatures, reconstructs the transaction and tests a one-unit change to the minimum. The second sends only read requests to Solana devnet, including the public transaction ID. It checks finalized slot 533717113, exactly matching bytes, instruction order, Raydium and SPL calls, balance changes for both token accounts and the two vaults, and the network fee. Public RPC retention and availability can affect this check. No wallet or secret is required. From the Agent Kit checkout run `npm run capsules:verify-pq -- --settlement`.

The [public proof](https://qavvi.xyz/sdk/devnet-ml-dsa-swap.json) contains the signed transaction, registration public key, prior account nonce and public swap terms. It excludes the private Capsule, challenge and opening. The public verifier therefore reports `hardwareVerified: false` when run without that private input. The test operator separately verified the Intel TDX evidence against the precise inner Raydium swap.

## Use the SDK

Import `@qavvi/capsules/pq-swap` from the standalone SDK or `qavvi-agent-kit/solana/pq-swap` from the full kit. See the [Wallet Standard example](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/authorize-swap.mjs). This is experimental devnet code. Use dedicated test keys and tokens only.

1. Create an ML-DSA-44 key with a trusted local signer. Keep the secret and any backup outside the app. `deriveDevnetVector(publicKey)` takes a raw 1,312-byte key. Confirm the derived address with the asset owner. Derive both classic SPL associated token accounts with this off-curve owner.
2. Confirm the devnet genesis hash and Vector deployment. `createDevnetVectorRegistration({publicKey, feePayer, recentBlockhash})` returns a v1 registration message. It creates the 21,932-byte account in three instructions. Obtain current rent and simulate before explicitly approving the registration. For this run the account required 0.0568045 devnet SOL in rent reserve. Use a v1-capable signer and fund the token accounts separately. The signer must keep access to the ML-DSA key to use those tokens.
3. Ask for a direct WSOL and test USDC quote with `quoteDevnetSwap`. Set the Vector account as the sender. Require a fresh, encrypted wallet-policy Capsule of the canonical single Raydium instruction using an independently pinned worker and measured release. The TDX worker reviews the inner action. The client constructs the Vector envelope.
4. Pass that in-memory quote and the private review to `authorizeDevnetPqSwap`. Display the exact accounts, debit, minimum, fee cap, expiry and recipient. Require an explicit approval, an atomic one-use challenge store and the local signing callback. The callback receives the 39-byte Vector payload and returns a 2,420-byte ML-DSA-44 signature, using an empty context. No secret key is sent to Qavvi.
5. Verify the fee, validate the blockhash and request a sign-only fee-payer signature. Check the returned bytes with `inspectDevnetPqSwap` against the proof retained locally. A host application chooses whether to release these bytes. Treat the signed authorization as sensitive before submission. A relayer can replace the blockhash or pay the fee independently while the authorization is valid. Never automatically re-sign on timeout.
6. Use `verifyDevnetPqSwap` on the exact signed bytes. Supply the original private review, worker pin, independent hardware verifier and expected challenge for a combined check. Compare your expected transaction ID and approved terms. Pending transactions are safe to recheck by signature. [Settlement rules](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/pq-settlement.md).

```js
import { inspectDevnetPqSwap, verifyDevnetPqSwap } from "@qavvi/capsules/pq-swap";

export async function checkOrder({ proof, signedTransaction, expectedId, hardwareReview }) {
  const input = { proof, signedTransaction };
  const signed = inspectDevnetPqSwap(input);
  if (signed.signature !== expectedId) throw Error("Unexpected transaction");
  const result = await verifyDevnetPqSwap({ ...input, hardwareReview });
  if (!result.hardwareVerified) throw Error("Missing private hardware review");
  return result;
}
```

## What can fail

In the devnet test, the operator separately simulated two transactions using a valid fee signature. One decreased the minimum by one raw token unit. One removed the ML-DSA signature. Vector rejected both at instruction zero with `MissingRequiredSignature`. Only the unchanged approved version was submitted. Simulation results are operator observations, separate from public settlement evidence.

The implementation fixes the [Vector signing layout](https://github.com/blueshift-gg/vector/tree/0e97768/sdk/ts/src), devnet program `74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv`, program data address and deployment slot 522350558. Re-evaluate the program before updating these checks. The verifier trusts Solana RPC for chain state. Vector binds the account nonce, the authorized instructions and expiry slot. Ed25519 covers the v1 envelope, including its blockhash and resource limits. This route uses an existing on-chain program. The separate [SIMD-0759 inspector](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/typed-signers.md) is an offline implementation of a draft.

Private review does not hide submitted swaps. The program and SDK are experimental. A transaction signature cannot establish a fair price or protect a compromised signing device.
