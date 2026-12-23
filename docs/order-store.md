# Accept SOL and USDC with one order ledger

A customer can approve a payment, close their browser and come back after a timeout. A merchant needs to know whether the order was credited before asking the customer to do anything else. The Node.js order store keeps that answer in a local SQLite file shared by all your checkout processes.

It creates one unsigned mainnet payment per merchant order, accepts its signing challenge once, and marks the order paid only after the SDK checks the hardware review and matching finalized transaction. It cannot sign, send, refund or retry a payment.

Use [PostgreSQL](postgres-store.md) for application instances on separate hosts. Keep a single authoritative store per merchant. Running both backends against the same order IDs creates two independent sets of credits.

To hold credit until two mainnet providers agree, [configure a second settlement reader](settlement-witness.md) on every writer.

## Match your current order

Pass your original server-owned order terms as the second argument to `store.status(id, expected)`. The ledger rejects an ID, asset, sender, recipient, amount or fee cap that differs. If supplied, a slot window must contain the original stored window. Missing orders return `undefined`. Require `termsMatched === true` before showing a receipt against the current order. A plain `store.status(id)` does not compare terms.

## Provision once

Use Node.js 24.22.1 or later on macOS or Linux with [built-in SQLite](https://nodejs.org/api/sqlite.html). Use an SDK build that exports `@qavvi/capsules/order-store`. In the Agent Kit checkout import `qavvi-agent-kit/solana/order-store`.

Choose an absolute path in a private directory owned by the service user with mode `0700`. Use durable local storage and a trusted system clock. All server processes serving these orders must share this exact file. Ephemeral serverless filesystems, independent replicas and network filesystems are unsuitable.

Run this once during provisioning.

```js
import { openPaymentOrderStore } from "@qavvi/capsules/order-store";

const path = process.env.QAVVI_ORDERS_PATH;
openPaymentOrderStore({ path, create: true }).close();
```

On each regular startup, omit `create`. If the file is missing or incompatible, investigate before accepting orders. Replacing a lost database would also discard its replay protections.

```js
import { openPaymentOrderStore } from "@qavvi/capsules/order-store";

const orders = openPaymentOrderStore({ path: process.env.QAVVI_ORDERS_PATH });
```

The store creates a dedicated `0600` database. It checks ownership, links, the schema and the database version. Schema version 1 starts in a new file only. The store refuses to upgrade an unknown version or import an example database. Back up the ledger with a consistent SQLite backup and reconcile any payments made since the backup before resuming after a restore. Protect the database and its backups as sensitive order history.

## Register a payment before review

Authenticate the customer and authorize every operation on their order. Use your server’s order ID, verified payer address, destination, price and fee limit. Never take the price or destination from the payment submission. IDs are unique across assets and accept 1 to 128 ASCII letters, digits, underscores or hyphens.

```js
import { parseUsdcAmount } from "@qavvi/capsules/usdc";

const checkout = await orders.create({
  id: order.id,
  asset: "USDC",
  sender: order.payer,
  recipient: merchantWallet,
  amount: parseUsdcAmount("12.50"),
  maxFeeLamports: "5000",
});
```

For SOL, set `asset: "SOL"` and replace `amount` with `lamports`, for example `lamports: "1000000"`. Use positive integer strings for raw amounts and fee limits. The fee limit is in SOL lamports for both assets. USDC requires existing associated token accounts for both wallet owners.

The SDK checks mainnet identity and requests a [confirmed blockhash](https://solana.com/docs/rpc/http/getlatestblockhash). It stores the exact unsigned message, terms, deadlines and a digest of a random 32-byte challenge before returning. Identical payments using the same blockhash can produce identical bytes. The database rejects duplicates even with different order IDs. Reconcile the existing order before issuing a distinct one with a fresh blockhash.

By default the next 300 slots after the blockhash context are eligible, inclusive. To narrow this window, supply `slotWindow: { firstSlot, lastSlot }` from your trusted server when creating the order. Both must be positive safe integers covering at most 300 consecutive slots. The SDK takes the intersection and rejects a disjoint window. This policy cannot extend blockhash validity.

## Review and request one signature

Send `checkout.payment` and `checkout.maxFeeLamports` only to the authorized payer. Encode `payment.message` for transport and decode it to a `Uint8Array` before review. Use `reviewMainnetPayment(checkout.payment)` for [SOL](mainnet-payments.md) or `reviewMainnetUsdcPayment(checkout.payment)` for [USDC](usdc-guard.md). Check the selected account, ask for explicit disclosure consent and show the exact amount, destination and fee before signing.

Wire the guard’s `consume(challenge, expiresAt)` callback to an authenticated server operation. Resolve the order ID from the authorized order. Return only the boolean result.

```js
function consumeForSigning(order, { challenge, expiresAt }) {
  return orders.consume({ id: order.id, challenge, expiresAt });
}
```

Pass the guard’s exact expiry unchanged. The store later compares it with the signed review receipt. The first valid consumption wins across sessions. Both the review expiry and the 60-second order signing deadline apply. A refusal or storage error must stop signing. Consumption records a request for signing permission. Wallet approval and broadcast are separate steps. An interrupted handoff may have consumed the challenge without producing a payment.

## Credit the matching transfer

With the customer’s consent, send the private review and public transaction ID to the authenticated merchant server over an encrypted channel. Limit body sizes. The review includes cleartext payment details and a private opening. Keep it out of URLs, logs and analytics. The store persists neither the review nor wallet keys.

```js
async function creditOrder(order, { review, signature }) {
  return orders.verifyAndClaim({ id: order.id, review, signature });
}

function readStatus(order) {
  return orders.status(order.id);
}
```

The store selects the verifier from the registered asset. It checks the exact challenge, pinned hardware evidence, signed review, wallet signature, transaction bytes, fee and balance changes. The [USDC verifier](usdc-settlement.md) also pins the mint, decimals and both associated token accounts. Public attestation collateral comes from Qavvi. Solana RPC receives the public transaction ID and supplies [finality, slot and balances](https://solana.com/docs/rpc/http/gettransaction). This is an RPC-backed settlement check. It cannot independently prove consensus or establish when the user signed relative to review.

After verification, an [immediate SQLite transaction](https://www.sqlite.org/lang_transaction.html) rechecks the terms, consumed challenge, slot window and five-minute settlement deadline. The store records a single credit under the unique order ID and public transaction ID. It retains that ID for reconciliation. The local paid record is the extent of the atomic credit. Fulfillment in another service needs its own idempotency key and recovery process keyed by order ID.

## Recover without resubmitting

`status(id)` consults local storage only. It returns `undefined` for an unknown ID. For a known order it returns the asset, deadlines and effective slot window with one of these states.

| State | Merchant action |
| --- | --- |
| `open` | The signing challenge is still available. Use the original checkout. |
| `expired` | The unused signing challenge expired. Check for an unexpected transfer before replacing the order. |
| `pending` | The challenge was consumed. For `QAVVI_NOT_FINALIZED` or a failed lookup, check status and verify the same evidence later. |
| `reconcile` | The challenge was consumed and the settlement deadline elapsed. Check the same evidence with `reconcile` and escalate for manual review. Automatic credit is closed. |
| `paid` | The credit committed. Match the recorded signature, slot, fee and `creditedAt` to your fulfillment records. |

A timeout, missing RPC record or pending order never proves the customer failed to pay. Avoid another signature or submission while the result is uncertain. If the response to order creation was lost, the store cannot recover the challenge from its digest. Reconcile that order before issuing a new ID. Keep expired and completed records.

## Check late evidence without issuing a credit

Call `reconcile` when a customer has the original private review and public transaction ID but a delayed lookup left an order unresolved. Authenticate and authorize the request before accepting this sensitive disclosure. The store requires prior consumption of the order’s challenge. It will also check a previously credited order against its recorded signature, slot and fee.

```js
async function checkLatePayment(order, { review, signature }) {
  const result = await orders.reconcile({ id: order.id, review, signature });
  return {
    state: result.order.state,
    matchedSlot: result.settlement.slot,
    authorizesCredit: result.authorizesCredit, // always false
  };
}
```

This runs the same pinned hardware, signature, message, fee, execution and slot checks as `verifyAndClaim`. A late lookup can match a transfer that settled within the original slot window. A transfer outside that window still fails. Verification also requires acceptable hardware collateral at lookup time.

The result includes the verified historical settlement and the local order state read again after the RPC response. Another process may already have credited the order while this lookup was running. This function never credits, extends a deadline, triggers fulfillment, or retries. If evidence is missing or invalid it throws, leaving the ledger unchanged. Keep manual reconciliation separate from your normal fulfillment path.

## Operational limits

The synchronous SQLite operations can wait up to one second for a lock. Handle storage errors by stopping the operation and consulting the ledger. Use a dedicated worker thread if that wait would block other requests. Close with `orders.close()` after draining outstanding calls.

## Run the tests offline

```sh
node --test tests/capsule-order-store.test.mjs
```

The suite exercises both asset paths with local review signatures, simulated hardware and RPC data, independent SQLite connections, restarts, timeouts and invalid inputs. It sends no transaction and demonstrates no live settlement.
