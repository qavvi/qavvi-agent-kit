# Share one payment ledger across Node servers

Use `@qavvi/capsules/postgres-store` when multiple checkout servers accept SOL and USDC against the same orders. Every instance must connect to the **same writable PostgreSQL primary**. A customer can start on one instance, return to another and retrieve the same receipt.

The ledger records a single credit per verified order. Your application still authenticates the payer, sets the price and fulfills the order. This store never signs, submits, refunds or retries a transfer.

To hold credit until two mainnet providers agree, [configure a second settlement reader](settlement-witness.md) on every writer.

## Provision the ledger once

Use a dedicated database or private schema namespace. Run the supplied migration as a separate owner role against the intended primary. Choose the database through your deployment's protected configuration. Run this command from an application with the SDK installed.

```sh
psql -X -v ON_ERROR_STOP=1 -f node_modules/@qavvi/capsules/src/capsules/postgres-store.sql
```

In the Agent Kit checkout use `src/capsules/postgres-store.sql`. The script creates `qavvi_orders` and three tables. An existing namespace is an error. Investigate a conflict before proceeding. Dropping the schema or starting with empty tables discards replay protection.

Use a dedicated runtime role such as `qavvi_checkout`. Give it database access and only these schema and table privileges.

```sql
GRANT USAGE ON SCHEMA qavvi_orders TO qavvi_checkout;
GRANT SELECT, INSERT ON TABLE
  qavvi_orders.orders,
  qavvi_orders.consumed,
  qavvi_orders.credits
TO qavvi_checkout;
```

Keep ownership, schema creation, update, delete, truncate and grant privileges away from the runtime role. Check inherited roles and default grants too. Keep the schema out of exposed database APIs. A role with insert access can write a credit directly, so restrict that role to the trusted payment service. Never expose it to browsers, analytics jobs or customers.

## Mount the merchant handler

Supply `pg` in your Node application. The adapter accepts an existing `pg.Pool`. Use an SDK build that exports `@qavvi/capsules/postgres-store`. Within the Agent Kit repo the import is `qavvi-agent-kit/solana/postgres-store`.

Copy [the merchant handler](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/merchant/handler.mjs) from the matching Agent Kit revision into your server. Inject your store with `createMerchantHandler`. The convenience function `openMerchant` opens SQLite.

```js
import { openPostgresPaymentOrderStore } from "@qavvi/capsules/postgres-store";
import { createMerchantHandler } from "./handler.mjs";

export function mountCheckout({ pool, origin, sessions, orders }) {
  const store = openPostgresPaymentOrderStore({ pool });
  return createMerchantHandler({
    store,
    origin,
    sessionFor: cookie => sessions.verifyCookie(cookie),
    orderFor: ({ id, subject }) => orders.findForCustomer(subject, id),
  });
}
```

Call this once at startup. Mount the returned function on [the same-origin payment routes](https://github.com/qavvi/qavvi-agent-kit/blob/main/examples/solana/merchant/README.md). Configure a canonical HTTPS origin and validate the customer's session and CSRF token. Resolve ownership and immutable payment terms from your server on **every** request. The server controls the destination, payer, asset, amount, fee cap and any slot window.

Opening the adapter is synchronous. It does no provisioning or connectivity check. All five operations return promises. Your application owns the pool, handles pool errors and calls `await pool.end()` after draining requests. The store has no `close()` method.

## Authorize one signing attempt

The [payment lifecycle](order-store.md#register-a-payment-before-review) uses the same order fields as the local store. Use raw positive integer strings for SOL `lamports` or USDC `amount`. Both fee caps are in SOL lamports. The USDC route requires existing associated accounts. One order ID names one immutable payment across both assets.

1. Await `create(terms)` before review. It records the unsigned message, terms, deadlines and a digest of a random challenge. Duplicate messages or IDs cannot create a second order, even across servers.
2. Send the payment to the authenticated payer for [SOL](mainnet-payments.md) or [USDC](usdc-guard.md) review. Only the guard's signing callback should consume the challenge. Preserve the exact signed review expiry.
3. Await `consume({ id, challenge, expiresAt })`. Permit signing only if the resolved value is exactly `true`. A promise is truthy even when it will resolve to `false`. A refusal, timeout or error must stop the wallet handoff.
4. After payment, accept the customer's private review and public transaction ID over an authenticated encrypted channel. Await `verifyAndClaim({ id, review, signature })`. It verifies the review, wallet signature, transaction bytes, fee, slot and balance changes against the order. Solana RPC supplies the finalized record. The SDK relies on that provider for finality.

The store checks evidence outside the database transaction, then locks the order and rechecks its state before crediting. Database uniqueness constraints also prevent reusing the same transaction ID on another order. External fulfillment needs its own durable deduplication keyed by merchant order ID.

## Resolve conflicting transaction IDs

An RPC transaction result may omit `signature` and `transactionId`. If present, each must match the signature in the signed transfer. A conflicting primary result stops verification before the store contacts the second reader. A conflicting second result raises `QAVVI_SETTLEMENT_DISAGREEMENT`.

Keep the original review, signature and reservation. Investigate the provider response, then use `reconcile` with that same evidence. A match is read-only. Only an explicit `verifyAndClaim` can credit a still-eligible pending order. A fresh disagreement on a paid order leaves its credit intact. Never request another payment to resolve a label mismatch.

## Recover after an uncertain commit

A broken connection can lose the acknowledgement **after** PostgreSQL commits. Treat `QAVVI_LEDGER_UNAVAILABLE`, an unconfirmed commit, a timeout or a missing HTTP response as an unknown outcome. Never ask for a second signature or automatically resubmit a transaction. When the primary is healthy, read the same order again.

For direct SDK use, pass the original complete server-owned terms to check the order before acting on a stored credit.

```js
async function paidReceipt(store, terms) {
  const row = await store.status(terms.id, terms);
  if (row?.state !== "paid" || row.termsMatched !== true) return;
  const { id, asset, signature, fee, slot, creditedAt } = row;
  return { id, asset, signature, fee, slot, creditedAt };
}
```

`status(id)` returns the ledger state only. `status(id, expected)` checks every expected field, including ID, asset, payer, recipient, exact raw amount and fee cap. If supplied, the slot window must contain the entire recorded effective window. Creation can narrow it to the next 300 slots after the blockhash context. A mismatch throws. An unknown ID returns `undefined` with either overload. Only the checked overload returns `termsMatched: true`. Neither operation rechecks RPC. Use the exact ledger ID used at creation. The example handler derives it from the authenticated subject and order ID.

| Primary reports | Next step |
| --- | --- |
| Unknown, unavailable or mismatched | Stop. Confirm the database, immutable terms and outcome of any in-flight writes before proceeding. |
| `open` or `expired` | A lost creation response cannot be reconstructed from the challenge digest. Reconcile before replacing an order. |
| `pending` | The signing attempt was reserved, even if its response was lost. Check the same evidence later if RPC returned `QAVVI_NOT_FINALIZED`. A missing record cannot establish nonpayment. |
| `reconcile` | The five-minute credit deadline has passed. Use `reconcile` with the original review and signature for manual investigation. A match always returns `authorizesCredit: false`. |
| `paid` | Compare the recorded transaction ID with the expected payment. Return the existing receipt and deduplicate fulfillment. |

Keep expired and paid records. A signing reservation is single-use, including when its acknowledgement arrives after the 60-second signing deadline. A matching transfer must fall within the original slot window. A later review cannot extend that window.

## Deployment checks

- Route reads and writes to the same primary with one authoritative writer. Avoid stale replicas or separate ledgers for retries. Use authenticated TLS and keep credentials in server-side secret management.
- Keep application and database clocks synchronized within five seconds. Check clock drift when investigating deadline failures.
- Configure bounded pool acquisition and request timeouts. The adapter sets a one-second lock timeout, five-second statement and idle-in-transaction timeouts, and synchronous commit inside each transaction. These limits do not bound the full request.
- Use the driver's default `bytea` and `bigint` decoding. Test with the runtime role and an isolated staging database before enabling checkout.
- Protect database files, backups and connection diagnostics. The ledger contains unsigned messages, payment terms and public transaction IDs. Keep the private review, challenge and session credentials out of logs, traces and analytics.
- Test failover and restoration. Pause approvals and fulfillment if committed writes may be missing. Reconcile the affected interval before reopening checkout.
