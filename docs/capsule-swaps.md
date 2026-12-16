# Review and verify a Solana devnet swap

The wallet reviews one direct Raydium CPMM exact-input swap, signs the exact message and checks what settled. Use test tokens only. Anyone can see a submitted transaction. The hardware protection covers the private review.

Use `@qavvi/capsules` version 0.16.0 or the matching checkout of the Agent Kit. For the full kit replace the package prefix with `qavvi-agent-kit/solana`.

## Test it in Moss

[Open the devnet swap](https://chat.qavvi.xyz/#swap) or type `/swap 0.0005 WSOL for USDC` in Moss. Preview a price without a wallet. The SDK uses `getDevnetPoolQuote` for this step. The MCP tool `quote_devnet_swap` requires explicit consent to read the public devnet pool. Neither creates a transaction.

With a devnet wallet connected, save the encrypted Capsule review before signing. To check a completed swap later, open **Verify a saved swap** with the wallet disconnected. Select the encrypted review and enter its passphrase and the public transaction signature. The browser verifies the proof and compares it with finalized devnet records.

In [this devnet test](https://explorer.solana.com/tx/3r3HREzv9iA62ZWag5XnfCcktYLXQZWjt5F5H97xrKjVXXsd76FuNUkLGbgxsGdhuJjpS23sVVS936z75RcCGsmR?cluster=devnet), the wallet sent 0.0005 WSOL and received 0.001905 test USDC against a 0.001886 minimum. Explorer shows the public swap. Checking the signed review also requires the private archive.

## Prepare the accounts

Choose the connected wallet's authorized account. Pin the cluster, program, canonical pool, fee configuration, mints and decimals independently of the site requesting the swap. Moss uses these Solana devnet addresses.

| Account | Address |
| --- | --- |
| Raydium CPMM | `DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb` |
| Pool | `GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi` |
| Fee configuration | `5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy` |
| Wrapped SOL, 9 decimals | `So11111111111111111111111111111111111111112` |
| Test USDC, 6 decimals | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` |

Both associated token accounts must exist before signing. If needed, separately review and approve account creation, rent, network fees and wrapping test SOL. Confirm that setup finalized before proceeding. Setup runs outside the Capsule. Returning WSOL stays wrapped.

## Check a target before requesting a signature

Start with a wallet-free pool read. Your app computes the expected return locally. The RPC sees the same seven public pool addresses in the same order for either direction, plus connection and timing data. This step sends no trader address, input amount or target. Ask before using the network.

```js
import {
  getDevnetPoolQuote, quoteDevnetSwap, assertFreshDevnetQuote,
} from "@qavvi/capsules/quote";

const amountIn = "1000000"; // 0.001 WSOL
const targetAmountOut = "3500"; // 0.0035 test USDC, chosen by the user
const slippageBps = 50; // 0.5%
const preview = await getDevnetPoolQuote({
  connection, direction: "WSOL-USDC", amountIn, slippageBps,
});
if (BigInt(preview.expectedAmountOut) < BigInt(targetAmountOut)) {
  throw new Error("Target not reached. No swap prepared.");
}
```

Once the user chooses to review, request a fresh quote for the authorized Wallet Standard `account` on your trusted devnet `connection`. Pass the original target again. If the market moves below it, `quoteDevnetSwap` throws with code `QAVVI_TARGET_NOT_MET` before requesting a blockhash. Return to the preview and wait for a new decision.

```js
const quote = await quoteDevnetSwap({
  connection,
  sender: account.address,
  pool: "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi",
  ammConfig: "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy",
  inputMint: "So11111111111111111111111111111111111111112",
  inputDecimals: 9,
  outputMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  outputDecimals: 6,
  amountIn, targetAmountOut, slippageBps,
  expectedFeeRatePpm: 2500, // 0.25%
});
```

All amounts use positive integer strings in the mint's smallest units. The SDK uses the higher of the target and the slippage minimum for both `quote.policy.minAmountOut` and the instruction's `minimumAmountOut`. For example, an estimate of 3510 with 0.5% slippage permits 3493. A target of 3500 raises the signed minimum to 3500. The hardware worker checks that minimum in the encrypted review. Simulation reveals the transaction to your RPC and a submitted swap is public.

Display the input, expected output, pool fee, slippage and actual minimum separately. The actual output may differ from the estimate. Omit `targetAmountOut` to use only the slippage limit. For the reverse trade set `direction` to `USDC-WSOL`, swap the mints and decimal counts, and express the target in raw WSOL. The [Vector example](../examples/solana/authorize-swap.mjs) accepts the same optional target for WSOL to test USDC swaps.

Only use the original in-memory quote. It expires after 50 seconds or earlier if the blockhash expires. The SDK permits 0 to 500 basis points of slippage. Creator fees, Token-2022, delegated accounts, address lookup tables, extra instructions and aggregator routes are outside this profile.

## Review and request one signature

Use a [trusted release and hardware verifier](tdx/README.md) and the [attested wallet transport](solana-capsules.md#private-review-with-a-wallet-selected-policy). Issue a fresh challenge in the wallet. The wallet integration supplies the account, trusted connection, local challenge store and explicit consent controls described in the [wallet guide](capsule-wallet.md).

```js
import { reviewSolanaTransaction } from "@qavvi/capsules";
import { createSolanaReview } from "@qavvi/capsules/review";
import { signWithWallet } from "@qavvi/capsules/wallet";

const challenge = await issueWalletChallenge(); // 32 random bytes as lowercase hex
const context = { message: quote.message, policy: quote.policy,
  workerPin, verifyHardware, challenge };
const proof = await reviewSolanaTransaction({
  ...context, transport, walletPolicy: true,
});
const review = await createSolanaReview({ ...context, ...proof });

// Obtain explicit approval for this quote and for sharing with the RPC.
await assertFreshDevnetQuote(quote, connection);
const signedTransaction = await signWithWallet({
  ...context, ...proof, wallet, account, connection,
  preflight: { rpc, allowDisclosure, maxFeeLamports: "10000", simulate: true },
  confirm: async (checked) =>
    checked.hardwareVerified && Date.now() < quote.expiresAt &&
    await confirmExactSwap(checked) === true,
  consume: (nonce, expiresAt) =>
    nonce === challenge && Date.now() < quote.expiresAt &&
    consumeWalletChallengeOnce(nonce, expiresAt),
});
```

`rpc` returns the parsed JSON-RPC result. `allowDisclosure` must obtain permission to send the message and simulation to that RPC. `confirmExactSwap` must show the verified terms and fee to the user. `consumeWalletChallengeOnce` must atomically claim a previously issued, unexpired challenge. These callbacks belong to your wallet. Stop on any failed check or expired quote. Never fall back to a software review.

## Verify finalized settlement

Signing returns bytes only. Before broadcasting, recheck the session, expiry and user authorization. Save the original signed bytes and review privately. Broadcast those exact bytes once to the trusted devnet RPC. If the response is uncertain, keep the original signature and check its status. Never automatically resubmit.

```js
import { verifyDevnetSwapSettlement } from "@qavvi/capsules/settlement";

const settled = await verifyDevnetSwapSettlement({
  review, workerPin, verifyHardware, signedTransaction,
  expectedChallenge: challenge,
  maxFeeLamports: "10000",
});
// settled.amountIn, settled.amountOut and settled.minimumAmountOut are
// raw token units. settled.fee is the network fee in lamports.
```

The verifier derives the signature from the wallet bytes. It authenticates the signed review, hardware evidence, wallet signature and exact message locally, then checks finalized execution, token transfers, trader and vault balance changes, and network fees. The devnet RPC is trusted for execution metadata and finality. Only the public signature and request settings go to the settlement RPC.

If the error code is `QAVVI_NOT_FINALIZED`, retry the read-only check later. Other errors mean the result remains unverified. Checking a historical record does not authorize a new payment. For a saved review and signature, see the [settlement guide](capsule-settlement.md).
