# Qavvi Capsules for Solana

Check a Solana payment before your app asks a wallet to sign. The SDK encrypts the request for a verified Intel TDX worker, checks its ML-DSA-65 signature on the review and matches the transaction to your order. Your customer signs with their existing wallet.

[Measure compute](#measure-post-quantum-transactions) · [Accept SOL](#accept-sol-in-your-app) · [Accept USDC](#accept-usdc-in-your-app) · [Track orders](#track-orders-on-your-server) · [Check program upgrades](#pin-a-solana-deployment)

## Install

Use Node.js 24.22.1 or later on macOS or Linux for the live hardware checks. Install [the SDK from npm](https://www.npmjs.com/package/@qavvi/capsules) in your project and commit your lockfile.

```sh
npm install @qavvi/capsules@0.38.0
```

Check your installed version and run a live SOL review.

```sh
npm ls @qavvi/capsules
npx --no-install qavvi-check-payment
```

The command checks an unsigned SOL transfer in Intel TDX with example accounts and a fresh mainnet blockhash. It never connects a wallet, signs a transaction or sends funds.

[Run a local swap example](#try-a-swap-offline) · [Verify an SDK archive](#verify-an-sdk-archive) · [View the source](https://github.com/qavvi/qavvi-agent-kit/tree/main/src/capsules)

## Verify a completed mainnet payment

Verify the payer signature on [this 0.047729801 SOL transfer](https://explorer.solana.com/tx/4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF) and check the archived RPC report offline.

```sh
sig='4qh8N5kGsctD4iopRgdxtRubgZEV4TazpKgcBeqRyLSz19wVwDR9p9mkzsFpkoNwpqywx2yZ9dUYW5Cnr6BLybBF'
dir=node_modules/@qavvi/capsules/examples/solana/public-payment
npx --no-install qavvi-public-payment replay "$sig" "$dir/record.json" --sha256 ae22b38e5059fd8f13df21ee6376d443b834e472f8b5a7fea239d685de6b830c
```

The file reports slot 485853042 and index 7. The payer’s Ed25519 signature covers the transfer instructions. The block position, balance changes and finality are RPC observations. To check a separate hardware audit made after settlement against fresh mainnet data, run `npx --no-install qavvi-public-payment verify "$sig" "$dir/audit.json"`.

## Wallet compatibility in 0.38.0

[Run the Wallet Compatibility Lab](https://github.com/qavvi/qavvi-agent-kit/tree/main/tests/interop/wallet-lab) or import `verifyWalletCompatibility` from `@qavvi/capsules/wallet-lab`. Supply the [Solana Kit and web3.js previews](https://github.com/qavvi/qavvi-agent-kit/blob/main/tests/interop/wallet-lab/package.json) separately. The SDK checks the signed v2 bytes, ordered signers, signatures and transaction ID offline. It leaves the transaction and addresses out of the returned report.

You can also [check a saved simulation input](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/quantum.md) against both the expected file hash and the message ID. [Check sponsored SOL transfers](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/readiness.md) against the approved sender, recipient, amount and fee payer before contacting an RPC. These local checks cannot establish settlement.

For a completed SOL payment, [compare two pinned records](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/public-payment/README.md#pin-both-records-before-comparing) against the approved sender, recipient and amount. For optional local replay, install `litesvm@1.6.4` and `@solana/kit@8.7.0` in a separate project with Capsules. Add `--vm` immediately after both file digests to replay the signed v0 transaction if the records agree. Local replay uses the supplied starting balances and cannot prove finality.

## Available since 0.37.0

[Verify a mainnet transfer and its signed hardware audit offline](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/public-payment/README.md#verify-the-hardware-audit-offline). Use `qavvi-public-payment bundle` online to package the original public record and audit with current Intel verification data. Run `verify-bundle` offline with a separately trusted transaction signature and SHA-256. Add `--reference` to require agreement with a second record.

The SDK also exports `createPublicPaymentBundle` and `verifyPublicPaymentBundle` from `@qavvi/capsules/public-payment`. Verification stops if the Intel data expires. The hardware signed the audit after settlement. The wallet used Ed25519 and finality still comes from RPC.

## More payment and project checks

- [Capture and compare payment records](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/public-payment/README.md#capture-and-compare-records). Bring your provider’s original result bytes or use the CLI to save a public transfer. Replay checks the evidence without authorizing a credit.
- [Check the creator and fee allocation](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/project-history.md#replay-an-archived-account-file-in-the-cli) against pinned account data. The CLI can require the signed split to match.
- [Inspect the Launch Guard clock](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/launch-guard.md#check-the-lock-at-the-sale-slot). The local VM report distinguishes matching and missing timestamps.

## Verify signed project records

Import a history file and a saved checkpoint with `@qavvi/capsules/project-history`. Verify the signatures, see which fields conflict with your checkpoint and review the signed network fee on treasury approvals. The SDK reports differences in sponsored balances separately from signed records.

## More tools

- [Check a project's signed history](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/project-history.md) with `qavvi-project-history`. Save a checkpoint to detect changed or missing records.
- [Rehearse a guarded purchase](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/launch-guard.md) with `npx --no-install qavvi-launch-guard --demo`. The program is a local prototype.
- [Replay SIMD-0772 voting checks](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/simd-0772.md) with `qavvi-vote-registration --demo` and `qavvi-vote-peer --demo`. These use synthetic records.

## Measure post-quantum transactions

Use `qavvi-quantum` or `@qavvi/capsules/quantum` to verify the signed Edgenet transfer included in your installation and test a compute unit (CU) budget offline.

```sh
npx --no-install qavvi-quantum verify node_modules/@qavvi/capsules/benchmarks/readiness-transfer.json --max-cu 165
```

The SDK verifies the ML-DSA-44 fee payer signature. The archived RPC record reports 150 program CU, which excludes native signature processing. The default 10% margin gives a recommended limit of 165 CU. RPC records alone cannot prove consensus finality.

Use the [compute toolkit](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/quantum.md) to compare builds, catch regressions in CI and simulate signed transactions on Edgenet. On Solana devnet, you can also [check Vector signatures](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/vector.md) and [reconcile swap balances](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/vector-settlement.md). These checks leave mainnet signing unchanged.

## Accept SOL in your app

A wallet can check exactly what it is about to sign. A merchant can verify that the same payment settled before crediting an order. [Follow the payment guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/mainnet-payments.md) for the wallet callbacks and a SQLite checkout.

[Review a payment in React](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/react.md) with the TypeScript example. The `@qavvi/capsules/react` hook checks the worker and payment before your app asks the wallet to sign. React is optional. Use [project keys](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/react.md#optional-project-usage-in-nodejs) only in the Node client.

```js
import { reviewMainnetPayment } from "@qavvi/capsules/payment"

const guard = await reviewMainnetPayment({
  message, sender, recipient, lamports, challenge
})
```

Use an unsigned v0 message, independently trusted checkout terms and a fresh 32-byte challenge encoded in lowercase hex. This path accepts one native SOL transfer. Intel TDX protects the review and the worker signs it with ML-DSA-65. Your wallet signs with Ed25519. Simulation discloses the transaction to the RPC and settlement is public.

## Accept USDC in your app

Run `npx --no-install qavvi-check-usdc` for a live review of an unsigned 1 USDC message. This checks the review only. To include a disposable signature and local execution, [set up LiteSVM](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/usdc-rehearsal.md) and add `--rehearse`.

For a real order, use native Solana USDC and existing associated token accounts on both sides. Pass decimal strings to preserve exact amounts. The payer needs SOL for the network fee.

```js
import {
  createMainnetUsdcPayment,
  parseUsdcAmount,
  reviewMainnetUsdcPayment,
} from "@qavvi/capsules/usdc"

export async function reviewInvoice({ sender, recipient, price, recentBlockhash, challenge }) {
  const amount = parseUsdcAmount(price) // "12.50" becomes "12500000"
  const message = createMainnetUsdcPayment({ sender, recipient, amount, recentBlockhash })
  return reviewMainnetUsdcPayment({ message, sender, recipient, amount, challenge })
}
```

Take the wallet addresses and price from the authenticated order. Use a fresh blockhash and register a unique 32-byte challenge as lowercase hex. The returned guard checks the review before you [request disclosure consent and wallet approval](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/usdc-guard.md). Only the wallet signs the payment. Your app controls submission.

## Track orders on your server

| Server task | SDK import | Guide |
| --- | --- | --- |
| Keep SOL and USDC orders on one durable host | `@qavvi/capsules/order-store` | [SQLite](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/order-store.md) |
| Share orders across application instances | `@qavvi/capsules/postgres-store` | [PostgreSQL](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/postgres-store.md) |
| Authenticate SOL and USDC reviews with your server-side API key | `@qavvi/capsules/payment/server` | [Project reviews](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/react.md#optional-project-usage-in-nodejs) |

Choose one ledger. Reserve the signing attempt with `consume` and verify the finalized transfer with `verifyAndClaim` before fulfillment. By default the ledger relies on one Solana RPC for finality. [Require a second provider](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/settlement-witness.md) on every writer to hold credit if the records disagree. Neither option establishes independent consensus.

If the connection drops, check `status(id, expected)` against your saved terms before asking the customer to act. [Recover a USDC payment](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/usdc-recovery.md) with `qavvi-recover-usdc` or [check SOL evidence](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/mainnet-payments.md#verify-a-wallet-payment-from-the-terminal) with `qavvi-check-payment`. Never automatically resubmit. The [browser and HTTP handlers](https://github.com/qavvi/qavvi-agent-kit/tree/main/examples/solana/merchant) are examples in the Agent Kit repository.

## Pin a Solana deployment

Check who can mint tokens, freeze accounts or upgrade a program before deploying your app. The following commands read a public mint at a finalized slot, then inspect that saved observation offline. Choose a fresh output file.

```sh
mint=F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump
npx --no-install qavvi-authorities scan "$mint" --save mint.json &&
  npx --no-install qavvi-authorities inspect "$mint" --record mint.json
```

Use [`@qavvi/capsules/authorities`](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/authorities.md) to inspect up to ten accounts at one slot. [Pin the approved configuration](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/authority-lock.md) with `@qavvi/capsules/authority-lock`. For changes, [require ML-DSA-65 approvals](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/authority-approval.md) with `@qavvi/capsules/authority-approval`. Reviewers sign a statement tied to the exact file digest and release. Their signatures grant no on-chain authority.

Use [`qavvi-replay-authorities`](#share-a-recorded-account-history) to detect changes at earlier recorded slots, even if the latest check passes.

## Verify a transfer inside a block

```sh
npx --no-install qavvi-verify-settlement --demo
```

[Follow a 0.01 SOL transfer from block votes to account balances](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality-settlement.md). Capsules checks the exact signed transaction against the block ID and verifies the fee and recipient credit against a separately signed replay record. The demo uses synthetic validator votes and a local LiteSVM transfer. You can run the transfer again with the optional VM. Live deployment requires authenticated network records and replay evidence.

## Verify post-quantum block votes offline

For the 44-byte peer header in the merged proposal, [replay peer votes across epochs](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/simd-0772.md#replay-peer-votes-across-epochs) with `@qavvi/capsules/vote-peer`. Supply each epoch's trusted stake and peer mapping separately. The older tools below use the archived 76-byte format.

Run `npx --no-install qavvi-verify-finality --demo` to check synthetic ML-DSA-44 votes, dual stake thresholds and a missing epoch. The [SIMD-0772 guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality.md) covers streaming votes and replaying exported proofs with `@qavvi/capsules/finality`. This draft verifier requires independently authenticated epoch records. It does not change payment settlement or verify transaction inclusion.

Run `npx --no-install qavvi-serve-finality --demo` to [serve a proof locally](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality.md#run-a-local-proof-service). The service restores five synthetic votes from SQLite. It withholds the proof until a sixth vote fills a missing epoch. A separate client checks the block without trusting the server's verdict. This requires Node.js on a local POSIX filesystem.

Run `npx --no-install qavvi-observe-finality --demo` to save an incomplete vote collection, restart the observer and verify the missing epoch with a late vote. [Integrate a capture stream](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/finality.md#capture-votes-and-resume-after-a-restart).

## Other integrations

[Test your own transaction](https://qavvi.xyz/readiness) or [run readiness checks and local execution in CI](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/readiness.md).

[Compare 64 real test transfers](https://qavvi.xyz/benchmark) or [use the benchmark verifier and v2 byte budget](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/benchmark.md).

[Verify draft consensus offline](https://qavvi.xyz/consensus) or [rebuild the evidence and run two independent vote verifiers](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/consensus.md).

**Direct exchange on Edgenet.** Verify two ML-DSA-44 signatures and both test asset transfers with `npx --no-install qavvi-verify-edgenet-swap --settlement`. [Read the example](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/edgenet-swap.md).

**Native Edgenet transfer.** One ML-DSA-44 signature authorized a 0.001 test SOL transfer and the sender paid the 5,000 lamport fee. [Verify slot 555506](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/edgenet.md) with `npx --no-install qavvi-verify-edgenet`. Add `--settlement` to request finalized records from the temporary cluster.

**Mainnet inspection.** Run `npx --no-install qavvi-vault-preview` to check a public pool and sign locally with disposable test keys. The [read-only SDK](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/vault-operator.md) can check a release, account state and settlement. It has no submission API.

**Post-quantum swap authorization on devnet.** [Verify the ML-DSA-44 swap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/pq-swaps.md) with `npx --no-install qavvi-verify-pq-swap --settlement`. This separate SDK path uses a Vector account, a standard Ed25519 fee payer and a Solana v1 envelope. The direct wallet path below uses legacy or v0 messages.

[Swap test tokens in Moss](https://qavvi.xyz/chat#swap) or [integrate a verified devnet swap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-swaps.md). The hardware review is encrypted. Simulation sends transaction details to the RPC, and settlement is public.

Check that the transaction reaching a wallet matches the message your worker reviewed. The wallet verifies the worker signature, checks every message byte, asks for consent and consumes one challenge. The wallet adapter returns signed bytes to your app. The adapter does not broadcast. Moss can submit a reviewed devnet swap after explicit wallet approval.

[Try a hosted review](#hosted-review) · [Check an actual transaction](https://qavvi.xyz/capsule-check) · [Export a private review](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-check.md) · [Use a Wallet Standard account](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md)

For an end-to-end test, [run a measured worker](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx-worker.md) and [verify a devnet transfer](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-devnet.md). You can check hardware before funding a test wallet.

## Private review with a wallet-selected policy

Run `npm run capsules:probe` from the installed Agent Kit checkout for a live hardware check without a wallet. Use the [release fingerprint and measurements](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/tdx/README.md) from an independently trusted checkout with the relay endpoint `https://qavvi.xyz/api/solana/v1/tdx`.

Use the [Dstack enrollment guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-dstack-enrollment.md) to approve the guest and pin its fresh key. The app and wallet each verify Intel evidence with independent release pins. The browser export `@qavvi/capsules/tdx/verify` also supports fetching signed Intel collateral through a cache. Keep the reviewed client and pins under your control if you do not want to trust website updates.

```js
import { reviewSolanaTransaction, checkBeforeSigning } from "@qavvi/capsules"
import { capsuleHttpTransport } from "@qavvi/capsules/http"
import { createTdxVerifier } from "@qavvi/capsules/tdx"

const transport = capsuleHttpTransport({ url: relayEndpoint })
const verifyHardware = createTdxVerifier({ measurements: approvedMeasurements })
const result = await reviewSolanaTransaction({
  message, policy, challenge, workerPin, transport,
  walletPolicy: true, verifyHardware
})
// The wallet supplies the final message, challenge, policy and trust settings.
const checked = await checkBeforeSigning({
  ...result, message: finalMessage, policy: walletPolicy, challenge,
  workerPin: walletPin, verifyHardware: walletVerifier,
  connection, confirm, consume
})
```

The relay receives a nonce and a padded encrypted request. The measured guest checks the decrypted message and limits. A changed measurement, changed signing identity or missing proof stops the request. The worker does not sign or publish the transaction. RPC simulation exposes it to the RPC operator. Broadcasting makes it public. The separate hosted software example below allows its worker to read the message.

## Private price watch

Use `getDevnetPoolQuote` to read the same seven public accounts in the same order for either direction. Compare the returned `expectedAmountOut` with your target locally as integers. The RPC sees the pool, IP address and request timing. The request omits your wallet, amounts and target. Activity later in the flow can reveal trade details.

Pass `targetAmountOut` as a positive string in output base units to `quoteDevnetSwap` for a fresh check. The signed review and the Raydium instruction cover the stricter of your target and the slippage minimum. A quote below target fails with `QAVVI_TARGET_NOT_MET`. A watch never authorizes a wallet signature. See the [Agent Kit watch](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/watch-swap.md) and [swap guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-swaps.md).

## Supported wallet messages

| Instruction | What the wallet checks |
| --- | --- |
| Native SOL transfer | Sender, recipient and maximum lamports |
| [Classic SPL Token](https://solana.com/docs/tokens/basics/transfer-tokens) `TransferChecked` | Mint, decimals, sender and recipient wallets, both associated token accounts and maximum amount |
| [Raydium CPMM](https://github.com/raydium-io/raydium-cp-swap) `SwapBaseInput` | Canonical pool, configuration, mints, vaults, accounts, exact input within a cap and minimum output at or above a floor |

One instruction, one signer who pays fees, legacy or v0, static keys only. A new blockhash needs a new review. No address lookup tables, setup or cleanup, compute budget instructions, delegated transfers, Token-2022, multi-hop or aggregator routes. Use existing associated token accounts. Wrapped SOL must be wrapped separately in advance.

[Require hardware verification](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx.md) for any of these profiles with your own measured Intel TDX guest. Standard workers use a pinned signing key alone.

## Verify an SDK archive

For a direct download, copy [`solana-capsules.sha256`](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/solana-capsules.sha256) from an independently trusted Agent Kit revision into your project. The commands below use the last release listed in that file. For an earlier npm release, keep only its line in your copy. Archives from before the first npm release are available from `https://qavvi.xyz/sdk/` instead.

```sh
archive=$(awk 'END {print $2}' solana-capsules.sha256) &&
  curl -fsSL "https://registry.npmjs.org/@qavvi/capsules/-/${archive#qavvi-}" -o "$archive" &&
  tail -n 1 solana-capsules.sha256 | shasum -a 256 -c - &&
  npm install --ignore-scripts "./$archive"
```

The install runs only if the SHA-256 checksum matches. Keep the archive alongside your lockfile for future installs.

## Try a swap offline

Run this command in the project where you installed `@qavvi/capsules`.

```sh
npx --no-install qavvi-capsule-example my-swap
```

The example creates a fresh local worker and writes two test messages to a new folder. Run the two commands it prints. The original keeps a 25 USDC minimum. The second drops it to 20 USDC and fails verification. No RPC, wallet, hardware or funds required.

[Encrypt a review](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-check.md#encrypt-a-review) · [Set a fee cap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md) · [Verify devnet settlement](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-settlement.md)

## Run examples from source

In the [Agent Kit checkout](https://github.com/qavvi/qavvi-agent-kit), use `qavvi-agent-kit/solana` in place of `@qavvi/capsules` in import paths. Run `npm run capsules:pack` in the kit to rebuild the standalone archive.

To run the [offline example](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/demo.mjs) with synthetic values and no wallet or RPC, use a fresh directory on macOS or Linux.

```sh
git clone https://github.com/qavvi/qavvi-agent-kit.git
cd qavvi-agent-kit
npm ci --ignore-scripts
npm run capsules:demo -- sample.json
npm run capsules:tokens
```

The [token and swap example](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/tokens.mjs) changes the amount and output floor by one unit. Both edits are within the configured limits. Both invalidate the original review.

The SOL demo rejects a change of one lamport, accepts the reviewed message once and rejects reuse. The demo creates both endpoints locally. Its fingerprint is for this run only. Keep the file path unused or omit the filename.

## Hosted review

Review a transaction without running a server. Your app encrypts the message, the wallet's exact policy, a fresh challenge and an opening for the Qavvi software worker. The worker reads those fields, checks the instruction against the supplied policy and signs a commitment. The wallet independently checks its own limits and every byte before it can sign. A hosted review alone gives no authority to move funds.

Use the following example after installing the SDK. It sends synthetic data to Qavvi. It never connects to a wallet or RPC. Both amounts satisfy the cap, but the second message differs from the reviewed bytes.

```js
import { createTransferMessage, inspectSolanaTransaction } from "@qavvi/capsules"
import { reviewHostedTransaction } from "@qavvi/capsules/hosted"

const workerPin = "55c760148ce2f84084d3dce6fc8687c00cc9ce1a8e000ca2d333168e828ec56d"
const policy = {
  genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  maxLamports: "1000"
}
const transfer = lamports => createTransferMessage({
  ...policy, lamports,
  recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4"
})
const challenge = Array.from(crypto.getRandomValues(new Uint8Array(32)),
  byte => byte.toString(16).padStart(2, "0")).join("")
const input = { policy, workerPin, challenge, message: transfer("500") }
const result = await reviewHostedTransaction(input)
const reviewed = { ...input, ...result }
await inspectSolanaTransaction(reviewed)
const changed = { ...reviewed, message: transfer("501") }
const blocked = await inspectSolanaTransaction(changed).then(() => false, () => true)
if (!blocked) throw Error("Expected a changed message to fail verification.")
console.log("Verified 500 lamports. Blocked 501 lamports.")
```

In the full Agent Kit import `qavvi-agent-kit/solana/hosted`. Use the same API for a classic SPL transfer or direct Raydium swap. Pin the expected worker fingerprint from a trusted release. Never learn it from the manifest, transaction or review. If it changes, stop and verify the rotation independently.

For a real wallet, issue and store the challenge on the wallet side. Use [the signing adapter](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md) with the final candidate, wallet-owned policy, trusted worker pin, fresh RPC checks, explicit approval and one-time challenge consumption. Never accept limits supplied solely by an agent. The [offline verifier](https://qavvi.xyz/capsule-check) checks historical evidence only.

### Hosted trust boundary

The SDK posts an empty JSON object to `https://qavvi.xyz/api/solana/v1/manifest`, verifies the signed profile and fingerprint, then posts the encrypted envelope to `/api/solana/v1/review`. Hosted reviews use the signed profile `qavvi/solana-hosted-v1`. No retries, credentials, redirects, signing or broadcast occur in the default client. Network metadata and payload length remain visible. A failed call requires a fresh review.

The hosted operator can see the decrypted request. The signature binds the result to a software key. It cannot prove hardware isolation, who chose the limits, the safety of a recipient or settlement on chain. For hardware verification, use an independently measured [TDX worker](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx.md) and require `verifyHardware` at both ends. Hardware-required checks reject hosted reviews.

### Replicated software workers

To run the same software profile under your own signing identity, call `await createHostedWorker({ seed, store })` from the hosted module. Route authorized POSTs to `worker.manifest()` for an empty JSON object and `worker.review({ manifest, request })` for the encrypted envelope. Use HTTPS, authorization, rate limits, generic errors, no request logs, no caches and body limits of 64 bytes and 24 KiB respectively. Configure clients with your own `url` and trusted `workerPin`. A trusted `fetch` wrapper can attach an authorization header.

Give replicas a dedicated random 32-byte signing seed from a secret manager. The HKDF signing info is `qavvi-sealed-v1/solana-hosted-v1-signing`. The commitment binding uses the signature label `solana-hosted-v1`. Keep the signing and storage encryption keys separate. The shared store must provide two asynchronous operations.

- `put(id, secretBytes, expiresAt)` encrypts and stores one fresh 32-byte KEM secret under the signed manifest hash (64 lowercase hex characters). Authenticate the ID and expiry, reject collisions and throw on failure. Copy the bytes before returning. Delete expired entries. The expiry is in Unix milliseconds, five minutes after issuance.
- `take(id)` atomically deletes and returns the matching unexpired secret as a new `Uint8Array`, or returns `null` if missing. Deletion must commit before release. Never restore a consumed slot, including during failover. The SDK consumes a slot before opening its ciphertext. A corrupt ciphertext can spend it. Request expiry is at most 90 seconds.

Call `worker.close()` on shutdown. This clears the local signing state. Other replicas may still redeem outstanding slots. Revoke a compromised identity by removing its pin and invalidating its stored slots. The SDK attempts to overwrite temporary key buffers. JavaScript, database backups and runtime snapshots can retain copies.

## 1. Set the policy and trust anchor

Configure the wallet and worker independently. Here is an example of the exact policy shape. Replace the example values with the intended cluster and accounts. Amounts are positive decimal strings representing unsigned 64-bit integers. The ceiling applies to the transfer, excluding network fees.

```js
const policy = {
  genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  recipient: "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3",
  maxLamports: "500000000"
}
```

### SPL transfer policy

Use these values in place of the SOL policy. `sender` and `recipient` are wallet addresses. Specify the amount in base units. Here the maximum is 2 USDC and the example sends 1 USDC.

```js
import { createTokenTransferMessage } from "@qavvi/capsules"

const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d"
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const policy = {
  kind: "spl-transfer", genesisHash, sender, recipient,
  mint: usdc, decimals: 6, maxAmount: "2000000"
}
const message = createTokenTransferMessage({
  ...policy, amount: "1000000", recentBlockhash, format: "v0"
})
```

### Swap policy

Pin the cluster, mints, pool and fee configuration outside the quote. Use an independently chosen minimum acceptable return. The following mainnet WSOL and USDC pool uses synthetic amounts for illustration. Supply your own quote and blockhash. The SDK provides no pricing, routing, simulation or execution guarantee.

```js
import { createSwapMessage } from "@qavvi/capsules"

const policy = {
  kind: "raydium-swap", genesisHash, sender,
  pool: "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4",
  ammConfig: "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: usdc, inputDecimals: 9, outputDecimals: 6,
  maxAmountIn: "10000000", minAmountOut: "100000"
}
const message = createSwapMessage({
  ...policy, amountIn: "1000000", minimumAmountOut: "120000",
  recentBlockhash, format: "v0"
})
```

The builder derives vaults and account addresses. The wallet checks the selected pool on mainnet or devnet. Show the exact input, minimum output, decimals, both mint addresses and pool to the user. The wallet trusts the deployed program, including any upgrades.

### Set up the worker

Create the worker in a trusted process. Provide a dedicated secret seed of exactly 32 random bytes from your secret store. Keep it separate from wallet keys and other services. Distribute the worker's public fingerprint over an authenticated channel to both app and wallet. Compare this pin on every call. A manifest or receipt supplied by a caller cannot establish trust on its own. To revoke a key, remove its fingerprint from trusted configuration. Verify a replacement separately.

```js
import { createSolanaWorker } from "@qavvi/capsules"
import { handleCapsuleRequest } from "@qavvi/capsules/http"

const worker = await createSolanaWorker({ seed, policy })
const publicFingerprint = worker.fingerprint

// Mount behind your authentication, per-user authorization and rate limiter.
export function handleAuthorizedRequest(request) {
  return handleCapsuleRequest(worker, request)
}
```

Mount POST handlers for `/capsules/manifest` and `/capsules/review`. Hardware workers use `/capsules/attest` in place of `/capsules/manifest` (96-byte request, 32 KiB reply, raw quote up to 16 KiB). Route both to the same live worker with the authorized policy. Each manifest uses a one-time key kept in memory. A restart invalidates outstanding sessions. Keep at most 64 outstanding manifests per worker. Call `worker.close()` at shutdown. HTTP JSON bodies are capped at 16 KiB, manifest requests at 64 bytes. Use TLS. The SDK sets no CORS policy and sends no cookies. For bearer authentication, pass a trusted Fetch wrapper to the transport. Your server must enforce access before the handler runs.

### Require hardware evidence

Use the Node `@qavvi/capsules/tdx` entry point. Inside a measured guest set `attest: quoteTdx` on `createSolanaWorker`. In each trusted verifier create `verifyHardware = createTdxVerifier({ measurements })` with independently pinned release measurements. Include that option on **every** call to review, inspect, verify or sign below. The app checks a fresh quote over the challenge nonce and signed manifest before sending the encrypted message. The wallet checks it independently. Refuse errors without retrying in software. Follow the [deployment and test instructions](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx.md).

## 2. Issue a challenge from the wallet

Create a fresh challenge for the current user and review. Retain it in the trusted session. The wallet must never accept a caller-selected challenge, signing identity, network connection, replay store or transfer policy.

```js
import { openCapsuleStore } from "@qavvi/capsules/store"

const store = openCapsuleStore("/absolute/private/dir/challenges.sqlite")
const challenge = store.issue()
```

The optional Node SQLite store needs an existing owner-only directory (mode 0700) on a POSIX machine. Use a persistent private file shared by all local verifiers for this trust boundary. Call `store.close()` on shutdown. The store records a challenge hash and expires it after 90 seconds. A backup rollback can undo consumption.

For browser wallets or distributed deployments, implement your own atomic store. Issue 32 cryptographically random bytes encoded as 64 lowercase hex characters. Bind the challenge to the authenticated wallet session. In one transaction, delete or mark the issued challenge used if it is still outstanding and both its own deadline and the signed deadline are in the future. Return literal `true` only after a successful commit. Reject unknown challenges. Never fall back on database failure.

## 3. Review the actual message

Use `transaction.serializeMessage()` for a legacy web3.js transaction or `transaction.message.serialize()` for a v0 transaction. These are unsigned **message bytes**. The wire transaction with its signature slots is a different format. You can also build the exact supported message with `createTransferMessage({sender, recipient, lamports, recentBlockhash, format: "v0"})`.

```js
import { reviewSolanaTransaction } from "@qavvi/capsules"
import { capsuleHttpTransport } from "@qavvi/capsules/http"

const transport = capsuleHttpTransport({
  url: "https://your-app.example/capsules",
  fetch: authenticatedFetch
})
const { capsule, opening } = await reviewSolanaTransaction({
  message, policy, challenge, workerPin, transport
})
```

Pass `capsule` and the private opening to the wallet over an authenticated private channel. Keep the opening, challenge, raw message, policy and seed out of logs, URLs and public proofs. You can supply `transport: worker` directly in a trusted single-process integration.

## 4. Check the final bytes and get consent

With a selected Solana Wallet Standard account, import `signWithWallet` from `@qavvi/capsules/wallet`. Pass the original `wallet` and `account` in place of the `signTransaction` callback in the example below. The adapter requests one signature and returns verified signed bytes without broadcasting. The user connects and chooses an account separately.

For a wallet with a sign-only adapter, use the following inside the trusted signing boundary. Independently read the final proposed message, pinned identity, session challenge, policy and trusted RPC connection. Display the full sender, destination, amount, cluster and fees. Return `true` only on an explicit user action. Require the same connected account and network throughout.

```js
import { signReviewedTransfer } from "@qavvi/capsules"
import { VersionedTransaction } from "@solana/web3.js"

const signedBytes = await signReviewedTransfer({
  capsule, opening, message: finalMessage, policy: walletPolicy,
  workerPin: walletPin, challenge: sessionChallenge,
  connection, consume: store.consume, confirm: showTransferForApproval,
  async signTransaction(unsignedBytes) {
    const tx = VersionedTransaction.deserialize(unsignedBytes)
    const signed = await wallet.signTransaction(tx)
    return signed.serialize()
  }
})
```

This example requires a wallet supporting web3.js `VersionedTransaction`. The callback receives complete unsigned wire bytes with one empty signature slot. Use a sign-only API. The SDK rejects changed bytes and invalid Ed25519 signatures after the callback. It cannot control a signer that independently broadcasts.

Alternatively call `checkBeforeSigning` with the same options except `signTransaction`, then hand only the returned `message` snapshot to your custom signer immediately. **Choose one path.** Both paths consume the challenge after consent and network validation. A replay could still show a prompt. Only one attempt can reach signing with a correctly implemented shared store. If signing fails after consumption, start a fresh review. Neither path retries.

A Solana [message](https://solana.com/docs/core/transactions/transaction-structure) contains a recent blockhash. The wallet checks its configured [genesis hash](https://solana.com/docs/rpc/http/getgenesishash) and [blockhash validity](https://solana.com/docs/rpc/http/isblockhashvalid) at confirmed commitment through the supplied RPC connection. Trust that RPC accordingly. Recheck freshness before any separate submission. The SDK deadline controls local handoff. It cannot invalidate a signature on chain.

For SPL and swaps, use a connection supporting `getMultipleAccountsInfoAndContext`. The wallet reads confirmed accounts before and after the approval UI. It stops if the second response comes from an older slot. It rejects missing, frozen, delegated or incompatible accounts, inconsistent mint or owner details and insufficient source balances. RPC sees the queried addresses. State can still change after these reads.

## 5. Verify independently

To compare transaction bytes later, save a [private review file](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-check.md) at review time. This file discloses the original transaction, policy and secrets used to open its commitment. Keep it private.

Only the `capsule` object is needed to authenticate the signed evidence alone. Save it as JSON. From the standalone package installation run:

```sh
npx --no-install qavvi-verify-capsule sample.json --pin "$TRUSTED_WORKER_PIN"
```

From the Agent Kit checkout use `npm run capsules:verify -- sample.json --pin "$TRUSTED_WORKER_PIN"`. Software evidence verifies offline. For a TDX proof append `--tdx trusted-release.json`. This requires current Intel verification data over the network and can fail if the platform is no longer trusted. The CLI reports expiry separately. It cannot grant permission to sign.

```js
import { verifySolanaCapsule, inspectSolanaTransaction } from "@qavvi/capsules"

const evidence = await verifySolanaCapsule({ capsule, workerPin })
const review = await inspectSolanaTransaction({
  capsule, workerPin, opening, message, policy, challenge
})
```

The first function authenticates the signed evidence. The second also checks the disclosed message, policy, challenge and opening. Both support archived evidence, including expired records. Neither checks current RPC state, user consent or reuse.

## What the evidence means

The [sealed protocol](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/sealed-protocol.md) derives separate AES-256-GCM keys for the request and reply using hybrid ML-KEM-768 and X25519. The worker checks a single supported instruction. A self-hosted worker uses local policy. The hosted software profile checks the wallet policy included in the encrypted request. It signs a receipt over the encrypted exchange and separately signs a binding between that receipt signature and the salted commitment with ML-DSA-65. The original software SOL commitment is SHA-256 of the UTF-8 JSON array below, without whitespace. Binary message data is standard padded base64. The client generates a fresh 32-byte opening in lowercase hex.

```js
["qavvi-solana-capsule-v1", opening, challenge, genesisHash, sender, recipient, maxLamports, messageBase64]
```

SPL, swaps, hosted and hardware profiles use the same encoding with this array. `entries` lists every normalized policy field as a key and value pair sorted by ASCII field name. `model` is `qavvi/solana-transaction-v2`, `qavvi/solana-hosted-v1`, `qavvi/solana-tdx-v2` or `qavvi/solana-tdx-wallet-v1`. The native-only review and inspection functions remain SOL-only.

```js
["qavvi-solana-capsule-v2", model, opening, challenge, entries, messageBase64]
```

The proof contains no plaintext transaction or opening. Hardware proofs include the quote and can reveal platform identifiers and measurements. It exposes the worker identity, timing, review ID and hashes. The app, worker and wallet see the transfer. A pinned signature identifies a key. Hardware verification requires the separate TDX check. Neither proves recipient safety or successful settlement. The worker uses deterministic checks without an AI model. Solana wallet signatures remain Ed25519 and published transfers remain public. This integration has no independent security audit.

## Share a recorded account history

Run `qavvi-replay-authorities` with `--dir history --pack observations.json-seq.br` to check and compress a directory of observations. To verify the bundle offline, replace both options with `--bundle observations.json-seq.br --history-sha256 "$EXPECTED_HISTORY"`. Supply the reviewed lock and lock digest in both cases. [See the commands and limits](https://github.com/qavvi/qavvi-agent-kit/tree/main/scripts/authority-replay#carry-an-account-history-in-one-file). Matching observations describe the recorded RPC replies. They cannot establish Solana consensus or rule out changes between samples.
