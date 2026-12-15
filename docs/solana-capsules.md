# Qavvi Capsules for Solana

Check that the transaction reaching a wallet matches the transfer your worker reviewed. The wallet verifies the worker signature, checks every message byte, asks for consent and consumes one challenge. The SDK never submits a transaction.

**Supported in 0.6.0** · One native SOL transfer, one signer who also pays the fee, a named recipient, and a maximum amount in lamports. Legacy and v0 messages with static keys only. A new blockhash needs a new review. SPL tokens, swaps, fee instructions, extra transfers, address lookups, durable nonce instructions and additional signers are rejected.

## Install

Install the standalone ESM package with TypeScript declarations from Qavvi. Use a current browser in a secure context or Node.js 24.22.1 or later for the examples.

```sh
npm install https://qavvi.xyz/sdk/qavvi-capsules-0.6.0.tgz
```

Commit the resulting lockfile. The source is also in the [Agent Kit](https://github.com/qavvi/qavvi-agent-kit/tree/main/src/capsules). If you already use that checkout, substitute `qavvi-agent-kit/solana`, `qavvi-agent-kit/solana/http` and `qavvi-agent-kit/solana/store` for the three imports below. Run `npm run capsules:pack` in the kit to rebuild the standalone archive.

To run the [offline example](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/demo.mjs) with synthetic values and no wallet or RPC, use a fresh directory on macOS or Linux.

```sh
git clone https://github.com/qavvi/qavvi-agent-kit.git
cd qavvi-agent-kit
npm ci --ignore-scripts
npm run capsules:demo -- sample.json
```

The demo rejects a change of one lamport, accepts the reviewed message once and rejects reuse. The demo creates both endpoints locally. Its fingerprint is for this run only. Keep the file path unused or omit the filename.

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

Mount only POST handlers for `/capsules/manifest` and `/capsules/review`. Route both to the same live worker with the authorized policy. Each manifest uses a one-time key kept in memory. A restart invalidates outstanding sessions. Keep at most 64 outstanding manifests per worker. Call `worker.close()` at shutdown. HTTP JSON bodies are capped at 16 KiB, manifest requests at 64 bytes. Use TLS. The SDK sets no CORS policy and sends no cookies. For bearer authentication, pass a trusted Fetch wrapper to the transport. Your server must enforce access before the handler runs.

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
import { reviewSolanaTransfer } from "@qavvi/capsules"
import { capsuleHttpTransport } from "@qavvi/capsules/http"

const transport = capsuleHttpTransport({
  url: "https://your-app.example/capsules",
  fetch: authenticatedFetch
})
const { capsule, opening } = await reviewSolanaTransfer({
  message, policy, challenge, workerPin, transport
})
```

Pass `capsule` and the private opening to the wallet over an authenticated private channel. Keep the opening, challenge, raw message, policy and seed out of logs, URLs and public proofs. You can supply `transport: worker` directly in a trusted single-process integration.

## 4. Check the final bytes and get consent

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

## 5. Verify independently

Only the `capsule` object is needed for historical evidence. Save it as JSON. From the standalone package installation run:

```sh
npx --no-install qavvi-verify-capsule sample.json --pin "$TRUSTED_WORKER_PIN"
```

From the Agent Kit checkout use `npm run capsules:verify -- sample.json --pin "$TRUSTED_WORKER_PIN"`. The offline CLI checks the signature and reports expiry separately. It cannot grant permission to sign.

```js
import { verifySolanaCapsule, inspectSolanaTransfer } from "@qavvi/capsules"

const evidence = await verifySolanaCapsule({ capsule, workerPin })
const review = await inspectSolanaTransfer({
  capsule, workerPin, opening, message, policy, challenge
})
```

The first function authenticates the signed evidence. The second also checks the disclosed message, policy, challenge and opening. Both support archived evidence, including expired records. Neither checks current RPC state, user consent or reuse.

## What the evidence means

The [sealed protocol](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/sealed-protocol.md) derives separate AES-256-GCM keys for the request and reply using hybrid ML-KEM-768 and X25519. The worker checks a single canonical transfer against its local policy. It signs a receipt over the encrypted exchange and separately signs a binding between that receipt signature and the salted commitment with ML-DSA-65. The commitment is SHA-256 of the UTF-8 JSON array below, without whitespace. Binary message data is standard padded base64. The client generates a fresh 32-byte opening in lowercase hex.

```js
["qavvi-solana-capsule-v1", opening, challenge, genesisHash, sender, recipient, maxLamports, messageBase64]
```

The proof contains no plaintext transfer or opening. It exposes the worker identity, timing, review ID and hashes. The app, worker and wallet see the transfer. A pinned signature identifies a key. It does not establish hardware attestation, trusted execution, model accuracy, safe recipients or successful settlement. The worker uses deterministic checks without an AI model. Solana wallet signatures remain Ed25519 and published transfers remain public. This integration has no independent security audit.
