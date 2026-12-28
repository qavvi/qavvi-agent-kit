# Accept a SOL payment on Solana mainnet

Let customers review a payment in your app and sign in their wallet. Credit the order only after your server verifies the exact transfer settled.

The Intel TDX worker signs the review with ML-DSA-65. The connected wallet authorizes the public transfer with Ed25519. This integration accepts one v0 System Program transfer between two ordinary wallet addresses. It excludes tokens, swaps, extra instructions and address lookup tables.

## Check a completed public transfer

With Capsules 0.37.0, [replay a bundled 0.047729801 SOL transfer offline](../examples/solana/public-payment/README.md#replay-the-record-offline) using the CLI or SDK. Check the wallet signature and exact file digest without a wallet or funds. You can also [capture a fresh record online and compare both files offline](../examples/solana/public-payment/README.md#capture-and-compare-records).

These records contain selected, normalized RPC fields. The wallet signature authenticates the message. Agreement cannot establish the source of either record, Solana consensus or a hardware review. [Verify the public hardware audit offline](../examples/solana/public-payment/README.md#verify-the-hardware-audit-offline) or [check it online](../examples/solana/public-payment/README.md#replay-the-checks). Qavvi created it after settlement. Neither the record nor the audit can replace the private pre-signing review and order checks below.

The payment readers check the [original transaction response](readiness.md) from the primary RPC and the optional [second provider](settlement-witness.md) before comparing payment details. Duplicate fields, nested RPC envelopes and fractional fees or balances that would round to whole lamports stop verification. If the result includes `signature` or `transactionId`, each supplied value must match the first signature in the signed bytes.

The [public audit](../examples/solana/public-payment/README.md#check-the-rpc-reader-offline) also rejects conflicting network, status and block responses. A repeated field such as `confirmationStatus` stops the audit even if its last value says `finalized`. A failed check leaves the payment unconfirmed by this tool. It does not establish that the transfer failed.

## Check the integration

Use Node.js 24.22.1 or later on macOS or Linux. Install [`@qavvi/capsules` from npm](https://www.npmjs.com/package/@qavvi/capsules) in your project and commit your lockfile. For direct downloads, [verify the SDK archive](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/solana-capsules.md#verify-an-sdk-archive) first.

```sh
npm install @qavvi/capsules
npx --no-install qavvi-check-payment
```

This requests a real hardware review using synthetic accounts and a current mainnet blockhash. No wallet, transaction signature or funds required.

In the full Agent Kit checkout, run `npm run capsules:payment` and use `qavvi-agent-kit/solana` and `qavvi-agent-kit/solana/payment` for the imports below.

## Rehearse a payment without moving SOL

Install the optional local Solana runtime in the same project. The command below has no wallet connection, recipient input or network submission path.

```sh
npm install --ignore-scripts litesvm@1.6.4 @solana/kit@8.7.0
npx --no-install qavvi-check-payment --rehearse
```

The SDK generates two disposable accounts and uses a local blockhash. A live Intel TDX worker reviews the example payment. The SDK checks the ML-DSA-65 signature, runs its Wallet Standard flow with a local Ed25519 signer and a simulated connection, and encrypts a recovery file in memory. LiteSVM executes the signed bytes locally. The rehearsal opens the file and compares its signature with the execution result, then checks that the recipient gained 1,000,000 lamports and the payer lost 1,005,000 lamports.

Look for `recoveredSignatureMatches: true` and `balanceChangesVerified: true`. Both `submittedToNetwork` and `mainnetSettlementVerified` stay false. This exercises the integration without testing a real wallet extension or establishing mainnet finality. The command writes no credentials or payment files.

Both review commands work without a project key. If your server sets `QAVVI_API_KEY`, they use the project review endpoint and stop on a failed key check. Keep project credentials on the server.

## Verify a Wallet payment from the terminal

On the [Qavvi Wallet payment screen](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/wallet.md#send-sol-on-mainnet), choose **Save an encrypted copy**. The file `qavvi-payment.encrypted.json` contains the private review and the wallet signature together. Use **Open saved payment** in [Wallet Explorer](https://wallet.qavvi.xyz/#payment) with the file and passphrase, or verify it in the standalone SDK.

For the CLI, use a password manager to create a temporary one-line UTF-8 passphrase file owned by you with permissions `0600` or `0400`. Set `SECRET_FILE` to its path. Never put the passphrase itself in a command or environment variable.

```sh
npx --no-install qavvi-verify-capsule --recover-payment "$HOME/Downloads/qavvi-payment.encrypted.json" \
  --passphrase-file "$SECRET_FILE"
```

For an older review-only file, set `SIGNATURE` to the public transaction signature from your wallet and run this command instead.

```sh
npx --no-install qavvi-verify-capsule "$HOME/Downloads/qavvi-review.encrypted.json" \
  --mainnet-payment "$SIGNATURE" --passphrase-file "$SECRET_FILE"
```

The verifier opens the archive locally, checks Intel TDX evidence against the release pins and verifies the ML-DSA-65 review. It checks the Ed25519 wallet signature over the same v0 SOL transfer and compares the complete signed bytes, the 5,000 lamport fee and balance changes with the [finalized Solana record](https://solana.com/docs/rpc/http/gettransaction). It requests public Intel verification data from Qavvi and sends the public signature to Solana mainnet RPC. Neither receives the archive or passphrase.

Exit code `0` means the payment matched. The JSON summary includes the slot, fee and hardware verification result. It omits the signature, addresses, amount and review. Exit code `2` means the RPC found no finalized record. Repeat only this read-only check later. Code `1` means verification failed. Remove the temporary passphrase file after use.

The summary alone cannot prove a match to someone else. Each verifier needs the original evidence. This check establishes a historical match and relies on RPC for finality and balances. It cannot prove when a review took place relative to signing or which order the payment covered. Merchants should use the independent checkout terms and challenge below.

## 1. Issue a unique checkout on your server

Use the selected payer, your order’s recipient and amount, and a fresh mainnet blockhash. Express amounts and fee limits as positive decimal strings in lamports.

```js
import { randomBytes } from "node:crypto"
import { createTransferMessage } from "@qavvi/capsules"

export function prepareCheckout({ sender, recipient, lamports, recentBlockhash }) {
  const message = createTransferMessage({
    sender, recipient, lamports, recentBlockhash, format: "v0"
  })
  return {
    sender, recipient, lamports, message,
    challenge: randomBytes(32).toString("hex"),
    maxFeeLamports: "5000"
  }
}
```

The fee limit is an example. **Before returning the checkout**, persist the exact unsigned message, challenge, terms, order ID, slot window and expiry. Enforce uniqueness separately on the message and the challenge. The challenge binds the hardware review to the order, but it is absent from the SOL instruction. Identical transfers using the same blockhash produce identical messages. Wait for a new blockhash on collision.

## 2. Review in the wallet app

Bundle the browser implementation of `buffer` for [hardware verification](capsule-tdx.md). Decode the original 152-byte message to a `Uint8Array`. Get expected terms independently from the authenticated checkout.

```js
import { reviewMainnetPayment } from "@qavvi/capsules/payment"

export async function reviewCheckout(checkout, account) {
  if (account.address !== checkout.sender) throw Error("Wrong wallet account")
  const { message, recipient, lamports, challenge } = checkout
  return reviewMainnetPayment({
    message, sender: account.address, recipient, lamports, challenge
  })
}
```

The result contains `transfer`, `workerPin`, `expiresAt`, a private `review` and a one-use `sign` function. Hardware verification uses SDK release pins. A failed check stops the flow.

## 3. Request approval and sign once

Call this handler only from the user’s payment action. Supply the original selected account from `wallet.accounts`, your trusted mainnet connection and the [Wallet Standard callbacks](capsule-wallet.md#rpc-callback).

```js
export async function requestSignature(guard, {
  wallet, account, connection, rpc, maxFeeLamports,
  askToShare, askToPay, consume
}) {
  return guard.sign({
    wallet, account, connection, consume,
    preflight: {
      rpc, simulate: true, maxFeeLamports, allowDisclosure: askToShare
    },
    confirm({ transfer, preflight }) {
      return askToPay(transfer, preflight.feeLamports)
    }
  })
}
```

- `askToShare(review, details)` must obtain explicit consent before the RPC operator sees the message and unsigned transaction for fee checks and simulation. `rpc(method, params)` returns only the parsed JSON-RPC result.
- `askToPay` displays both addresses, amount and fee. Return `true` only after the customer confirms.
- `consume(challenge, expiresAt)` atomically marks an issued, unexpired challenge used for signing across tabs and sessions. Return `true` only on success. This is separate from claiming settlement. A rejected attempt needs a fresh review.

Your app controls submission. Save the base58 signature from `signedBytes.subarray(1, 65)` before submitting once. [RPC acceptance](https://solana.com/docs/rpc/http/sendtransaction) does not guarantee settlement. On timeout, look up that signature. Never automatically sign or send a replacement.

### Save one encrypted payment file for recovery

An app using the SDK can keep the signed review and wallet signature together on the customer’s device. If a browser closes during submission, the customer can check the outcome later without finding the signature separately. Ask for a unique password of at least 12 characters before signing. Store it separately in a password manager.

```js
import { createPaymentRecovery, verifyPaymentRecovery } from "@qavvi/capsules/payment"

export async function saveRecovery(guard, signedBytes, passphrase, saveLocally) {
  const archive = await createPaymentRecovery({
    review: guard.review, signedTransaction: signedBytes, passphrase
  })
  await saveLocally(JSON.stringify(archive))
}

export async function checkRecovery(file, passphrase) {
  return verifyPaymentRecovery({ archive: JSON.parse(await file.text()), passphrase })
}
```

Call `saveRecovery` after the wallet signs and before your app submits the transaction. Supply a durable local save operation and handle any failure before broadcasting. Recheck expiry and blockhash validity if saving took time. This example never submits. The encrypted archive contains enough information to reconstruct the signed transaction. Anyone who obtains the file and its password could broadcast it while the blockhash is valid. Keep both private. Recovery cannot restore wallet keys.

A wallet with its own RPC can call `unlockPaymentRecovery({ archive, passphrase })` to authenticate the hardware review and signature without contacting Solana. The returned `{ review, signature }` is sensitive. Keep it in memory on the device, then check the exact finalized transaction separately. A successful unlock alone says nothing about settlement.

[Check this file with the standalone CLI](#verify-a-wallet-payment-from-the-terminal). The file version is `qavvi-encrypted-mainnet-payment-v1`. For an earlier review-only file, supply a separate signature with `--mainnet-payment`. The CLI and SDK open recovery files locally. They verify the hardware report, exact payment and wallet signature before sharing the public signature with mainnet RPC. They check the finalized record against the signed bytes, expected balance changes and a 5,000 lamport fee. They return a summary without addresses, signature, amount or private evidence.

If the RPC has no finalized record, the SDK throws `QAVVI_NOT_FINALIZED` and the CLI exits with code 2. This can also happen if the payment was never broadcast. Repeat only the read-only check and reconcile any uncertain status before considering another payment. The summary cannot authorize signing or credit a merchant order. Your merchant server needs the separate checks below.

## 4. Verify and credit the order once

**Treat the review as sensitive.** It contains the cleartext message and private opening. Only share it with an explicitly trusted verifier over an authenticated, encrypted channel with the customer’s consent. Keep it out of logs, analytics, public receipts and URLs. Never request wallet keys.

Load the order from your database. Only the signature and review come from the payer. The SDK verifies the review, exact message, wallet signature, fee and balance changes. It trusts its fixed mainnet RPC for [finality and balances](https://solana.com/docs/rpc/http/gettransaction).

```js
import { verifyMainnetPayment, claimMainnetPayment } from "@qavvi/capsules/payment"

function evidence(order, { signature, review }) {
  return {
    review,
    expectedMessage: order.message,
    expectedSignature: signature,
    expectedChallenge: order.challenge,
    sender: order.sender,
    recipient: order.recipient,
    lamports: order.lamports,
    maxFeeLamports: order.maxFeeLamports
  }
}

export function inspectPayment(order, submission) {
  return verifyMainnetPayment(evidence(order, submission))
}

export function settleOrder(order, submission, creditOnce) {
  return claimMainnetPayment({
    ...evidence(order, submission),
    claim: payment => creditOnce(order.id, payment)
  })
}
```

Use `inspectPayment` for a read-only check. For fulfillment, call `settleOrder` directly. It verifies the evidence before invoking `creditOnce` with the frozen settlement and challenge.

In **one database transaction**, recheck the open order, its stored terms and challenge, expiry and allowed settlement slot. Require unique constraints on both the signature and challenge across all orders. Credit the order once and mark it paid. Return literal `true` only after commit. See the [SQLite checkout example](../examples/solana/payment-checkout.mjs).

On `QAVVI_NOT_FINALIZED`, leave the order pending and repeat only the read-only check later. If the claim outcome is uncertain, reconcile the database first.

## Run the checkout example

From an installed Agent Kit checkout, run the tests with Node.js 24.22.1 or later.

```sh
node --test tests/capsule-payment-settlement.test.mjs
```

The tests use disposable keys, local review evidence, simulated RPC responses and a temporary SQLite file. They race two independent connections, reopen the database and reject duplicate credit. They also check a payment that expires during verification. No transaction goes to the network.

To use the example from the standalone SDK in a Node.js server, import it by file path from your project root.

```js
import { DatabaseSync } from "node:sqlite"
import { checkoutStore } from "./node_modules/@qavvi/capsules/examples/solana/payment-checkout.mjs"

const orders = checkoutStore(new DatabaseSync("orders.sqlite"))
const { payment, maxFeeLamports } = await orders.issue(orderId, {
  sender, recipient, lamports
})
```

Use the authenticated order ID for every operation. The server owns the price and destination. Send the payment fields and fee cap to the authorized customer, encoding the message bytes for transport. The wallet app calls `reviewMainnetPayment(payment)`. Connect its signing callback to `orders.consume(orderId, challenge, expiresAt)` on the server. After submission, call `orders.settle(orderId, { signature, review })` on the server. Use `orders.status(orderId)` to reconcile a timeout.

The example allows 60 seconds to claim the signing challenge and five minutes for settlement verification. It accepts settlement in the 300 slots after the checkout blockhash context. The blockhash can expire sooner. Treat late or ambiguous transfers as reconciliation cases. Keep the database private and durable. Do not delete completed orders to reuse their IDs. If fulfillment happens outside the database, enqueue it in the same transaction that records payment and deduplicate deliveries by order ID.
