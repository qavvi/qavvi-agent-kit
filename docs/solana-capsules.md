# Qavvi Capsules for Solana

Check that the transaction reaching a wallet matches the message your worker reviewed. The wallet verifies the worker signature, checks every message byte, asks for consent and consumes one challenge. The wallet adapter returns signed bytes to your app. Only the separate devnet test command submits a transaction after explicit approval.

[Check an actual transaction](https://qavvi.xyz/capsule-check) · [Export a private review](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-check.md) · [Use a Wallet Standard account](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md)

For an end-to-end test, [run a measured worker](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx-worker.md) and [verify a devnet transfer](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-devnet.md). You can check hardware before funding a test wallet.

## Supported messages in 0.10.0

| Instruction | What the wallet checks |
| --- | --- |
| Native SOL transfer | Sender, recipient and maximum lamports |
| [Classic SPL Token](https://solana.com/docs/tokens/basics/transfer-tokens) `TransferChecked` | Mint, decimals, sender and recipient wallets, both associated token accounts and maximum amount |
| [Raydium CPMM](https://github.com/raydium-io/raydium-cp-swap) `SwapBaseInput` | Canonical pool, configuration, mints, vaults, accounts, exact input within a cap and minimum output at or above a floor |

One instruction, one signer who pays fees, legacy or v0, static keys only. A new blockhash needs a new review. No address lookup tables, setup or cleanup, compute budget instructions, delegated transfers, Token-2022, multi-hop or aggregator routes. Use existing associated token accounts. Wrapped SOL must be wrapped separately in advance.

[Require hardware verification](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx.md) for any of these profiles with your own measured Intel TDX guest. Standard workers use a pinned signing key alone.

## Install

Install the standalone ESM package with TypeScript declarations from Qavvi. Use a current browser in a secure context or Node.js 24.22.1 or later for the examples.

```sh
npm install https://qavvi.xyz/sdk/qavvi-capsules-0.10.0.tgz
npx --no-install qavvi-capsule-example my-swap
```

The example creates a fresh local worker and writes two test messages to a new folder. Run the two commands it prints. The original keeps a 25 USDC minimum. The second drops it to 20 USDC and fails verification. No RPC, wallet, hardware or funds required.

[Encrypt a review](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-check.md#encrypt-a-review) · [Set a fee cap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md) · [Verify devnet settlement](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-settlement.md)

Commit the resulting lockfile. The source is also in the [Agent Kit](https://github.com/qavvi/qavvi-agent-kit/tree/main/src/capsules). If you already use that checkout, substitute `qavvi-agent-kit/solana`, `qavvi-agent-kit/solana/http` and `qavvi-agent-kit/solana/store` for the three imports below. Run `npm run capsules:pack` in the kit to rebuild the standalone archive.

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

The [sealed protocol](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/sealed-protocol.md) derives separate AES-256-GCM keys for the request and reply using hybrid ML-KEM-768 and X25519. The worker checks a single supported instruction against its local policy. It signs a receipt over the encrypted exchange and separately signs a binding between that receipt signature and the salted commitment with ML-DSA-65. The original software SOL commitment is SHA-256 of the UTF-8 JSON array below, without whitespace. Binary message data is standard padded base64. The client generates a fresh 32-byte opening in lowercase hex.

```js
["qavvi-solana-capsule-v1", opening, challenge, genesisHash, sender, recipient, maxLamports, messageBase64]
```

SPL, swaps and hardware profiles use the same encoding with this array. `entries` lists every normalized policy field as a key and value pair sorted by ASCII field name. `model` is `qavvi/solana-transaction-v2` or `qavvi/solana-tdx-v2`. The native-only review and inspection functions remain SOL-only.

```js
["qavvi-solana-capsule-v2", model, opening, challenge, entries, messageBase64]
```

The proof contains no plaintext transaction or opening. Hardware proofs include the quote and can reveal platform identifiers and measurements. It exposes the worker identity, timing, review ID and hashes. The app, worker and wallet see the transfer. A pinned signature identifies a key. Hardware verification requires the separate TDX check. Neither proves recipient safety or successful settlement. The worker uses deterministic checks without an AI model. Solana wallet signatures remain Ed25519 and published transfers remain public. This integration has no independent security audit.
