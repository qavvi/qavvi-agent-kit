# Merchant payment handlers

Add a reviewed SOL or USDC payment to an existing Node.js 24 application. The example accepts Web `Request` objects and returns `Response` objects. It starts no listener, holds no wallet keys and never submits a transaction.

To require a second source before the store credits an order, [configure a settlement witness](../../../docs/settlement-witness.md) and pass the configured store to `createMerchantHandler`. The `openMerchant` shortcut uses one reader.

For a separate check before fulfillment, [compare the signed payment with another RPC](corroborate.md). After credits post, [audit a batch of orders](audit.md) against the ledger. Both checks are read-only.

## Run offline

```sh
node examples/solana/merchant/offline.mjs
```

Run from the Agent Kit checkout. The handlers are in this repository. Both tests exercise the HTTP flow using an in-memory test double. They perform no hardware, signature or network verification. For the full SQLite and signed fixture tests, run `node --test tests/capsule-merchant-example.test.mjs tests/capsule-order-store.test.mjs` in the Agent Kit checkout.

## Mount in your app

Use Node.js 24.22.1 or later on macOS or Linux and **`@qavvi/capsules` 0.31.0 or later**. The handler requires `store.status(id, expected)` to confirm the stored order matches the current customer’s payment terms. It rejects existing rows without `termsMatched: true`. Only the recovery route requests `store.status(id, expected, "recovery")` to obtain the digest for a consumed, uncredited order.

[Provision a private order ledger once](../../../docs/order-store.md#provision-once). Copy `handler.mjs` alongside your server code. Call this setup function once and route same-origin `POST /payments/*` requests to the returned `handle(request)`. Call `close()` during shutdown after requests drain.

```js
import { openMerchant } from "./handler.mjs";

export function mountPayments({ sessions, orders, path, origin }) {
  return openMerchant({
    path,
    origin,
    sessionFor: cookie => sessions.verifyCookie(cookie),
    orderFor: ({ id, subject }) => orders.findForCustomer(subject, id),
  });
}
```

Supply the canonical HTTPS origin from server configuration, such as `https://shop.example`, without a trailing slash. Preserve the browser’s original origin and URL in your trusted HTTP adapter.

- `sessions.verifyCookie` must authenticate the session, check revocation and return `null` or `{ subject, expiresAt, csrf }`. Use a stable customer ID, Unix milliseconds and a [session-bound CSRF token](https://cheatsheetseries.owasp.org/cheatsheets/Cross-Site_Request_Forgery_Prevention_Cheat_Sheet.html) of 32 random bytes in lowercase hex. Use secure, HttpOnly, SameSite cookies.
- `orders.findForCustomer` must [authorize ownership](https://cheatsheetseries.owasp.org/cheatsheets/Authorization_Cheat_Sheet.html) on every call. Return `null` or a server-owned record with `id`, `subject`, verified payer `sender`, merchant `recipient`, `asset`, `maxFeeLamports` and either `lamports` for SOL or `amount` for USDC. Use integer strings in raw units, such as `"12500000"` for 12.50 USDC. Keep terms immutable. Never reuse an ID for the same customer.
- Apply rate limits, request timeouts and body limits at your HTTP edge. Disable request and response logging for these routes. Only send a private review with the payer’s explicit consent.

Both lookups can run more than once per request. Keep them read-only. The handler rechecks the session, customer and payment terms after asynchronous operations. If a session expires while the ledger commits a reservation or credit, the handler withholds the response but the commit can still stand. Sign in again and check `status` before taking any further action.

## Connect a browser

Copy [client.mjs](client.mjs) into your browser application. Its SDK imports use the Agent Kit package name for repository tests. Replace the prefix `qavvi-agent-kit/solana/` with `@qavvi/capsules/` when using the standalone archive. Install `bs58@6.0.0` alongside that SDK. Keep the ledger, database credentials and handler on your server.

Take the expected fields from the order the customer reviewed before creating the payment. Never copy them out of a payment API response. For USDC use the owner addresses and integer millionths. For SOL use `asset: "SOL"` and `lamports` instead of `amount`. Both use `maxFeeLamports` for the SOL network fee.

```js
import { createMerchantClient } from "./client.mjs";

export function startCheckout(order, session, ui) {
  const revision = ui.currentRevision();
  const expected = {
    id: order.id,
    asset: "USDC",
    sender: order.payer,
    recipient: order.recipient,
    amount: order.rawUsdc,
    maxFeeLamports: order.maxFeeLamports,
  };
  return createMerchantClient({
    expected,
    csrf: session.csrf,
    isCurrent: () => ui.currentRevision() === revision,
  });
}

export async function approvePayment(client, wallet, account, connection, ui) {
  return client.sign({
    wallet,
    account,
    connection,
    preflight: {
      rpc: ui.walletRpc,
      allowDisclosure: ui.askBeforeSimulation,
    },
    confirm: ui.confirmTransfer,
  });
}
```

Use an HTTPS origin. Increment the revision on logout, account or wallet selection changes, CSRF rotation and order edits, even when a user switches back. Keep `isCurrent` synchronous. Use the exact connected Wallet Standard account. Provide a trusted read-only Solana connection for blockhash validity and, for USDC, token account information. Supply a trusted RPC callback that returns the parsed JSON-RPC result. Ask permission to share the transaction for preflight. Show the verified transfer and quoted fee before requesting a signature.

Call `approvePayment` once in response to a user action. The client requests a hardware review, checks the returned terms and consumes one signing attempt. It returns `signedTransaction`, `review` and `signature`. It never broadcasts. Keep the result private. Save [encrypted recovery evidence](../../../docs/usdc-recovery.md) before a separate submission and stop if saving fails. Verify the current session, order and blockhash again before submitting.

## Confirm or recover a payment

After submission, call `await client.claim(askBeforeSharing)` with an explicit consent prompt. The merchant receives the private review and transaction signature, enough to reconstruct signed bytes. Require an affirmative decision every time. A claim checks settlement and records credit. Use `await client.reconcile(askBeforeSharing)` to check the same evidence without issuing credit.

If a request times out, the session changes, or the RPC cannot report finalization, **do not sign or send again**. Restore the original order and authenticated session. Create a fresh client with the same expected terms and call `await client.status()`. For a paid order, call `await client.receipt(savedSignature)` with the transaction ID you already saved. For an unresolved order, compare the original evidence with the finalized record before fulfillment. A pending order or expired reservation is insufficient evidence of either payment or failure.

### Restore a pending checkout in a new tab

Save the encrypted archive and transaction ID privately **before submission**. Never save the passphrase with the archive or send either to the merchant.

```js
import { createPaymentRecovery } from "@qavvi/capsules/payment";
import { createUsdcPaymentRecovery } from "@qavvi/capsules/usdc";

export async function saveEvidence(order, signed, passphrase, storage) {
  const seal = order.asset === "SOL" ? createPaymentRecovery : createUsdcPaymentRecovery;
  const { signedTransaction, review, signature } = signed;
  const archive = await seal({ signedTransaction, review, passphrase });
  await storage.saveForCurrentCustomer(order.id, { archive, signature });
}

export async function restore(client, saved, askForPassphrase) {
  const status = await client.status();
  if (status.state === "paid") return client.receipt(saved.signature);
  if (status.state !== "pending" && status.state !== "reconcile") return status;
  const passphrase = await askForPassphrase();
  return client.resume({ archive: saved.archive, passphrase });
}
```

Use a fresh client bound to the authenticated customer’s original order. The SDK opens and verifies the file locally, fetching public hardware verification data as needed. The only field sent to `/payments/recovery` is the order ID. The client checks the payer, recipient, asset and amount, then matches the original challenge, transaction bytes, fee limit and timing against the ledger digest. A failed check stops recovery. The client cannot sign after a recovery attempt.

Restoring returns the order state. It never submits a transaction, shares evidence or grants credit. For a known submission, offer a separate user action to call `client.claim(askBeforeSharing)` while pending or `client.reconcile(askBeforeSharing)` for a read-only check. Once the deadline passes only reconciliation is available. Each action rechecks the order after consent. If another tab finishes first, read the paid receipt with the saved transaction ID.

### When settlement is uncertain

The client allows up to 60 seconds for `claim` and `reconcile` so the server can verify the hardware evidence and consult both providers. Other requests time out after 12 seconds. A client timeout can occur after the server records a credit. Check the status of the original order first.

| HTTP response | Client error code | Next step |
| --- | --- | --- |
| 202 `not_finalized` | `QAVVI_NOT_FINALIZED` | The primary reader has no finalized record yet. Check the original payment later. |
| 503 `settlement_unavailable` | `QAVVI_SETTLEMENT_UNAVAILABLE` | The second reader could not confirm the transfer. Hold fulfillment until you can check the original evidence. |
| 409 `settlement_disagreement` | `QAVVI_SETTLEMENT_DISAGREEMENT` | The evidence conflicts. Hold fulfillment and have the merchant review the records. |

These responses contain only an `error` field. The client maps unexpected failures to `CHECK_STATUS`. It never retries automatically. Each request to share evidence requires fresh consent. A successful reconciliation alone cannot authorize fulfillment.

## HTTP contract

Every request includes only `id` plus the fields listed below. The server resolves the amount, recipient, asset and fee limit.

| Action | Extra fields | Result |
| --- | --- | --- |
| `create` | None | `201` with payment terms and base64 message |
| `consume` | `challenge`, `expiresAt` | `200` with `consumed: true` for one signing attempt |
| `status` | None | Local order state and deadlines |
| `recovery` | None | Pending or reconciliation status and a digest for local archive matching |
| `claim` | `review`, `signature` | `200` with a paid receipt after verification and durable credit |
| `reconcile` | `review`, `signature` | Read-only historical match, even after the local deadline. Never authorizes credit |
| `receipt` | None | Paid order ID, asset, public signature, Explorer link, slot, fee and credit time |

## Reproduce the integration tests

After `npm ci --ignore-scripts` in the repository, point `NODE_PATH` at a separate directory containing `litesvm@1.6.4` and `@solana/kit@8.7.0`. Run `node --test tests/merchant-rehearsal.test.mjs` and check that all three tests ran. Without the optional dependencies Node reports skips.

The SOL and USDC cases use ephemeral wallets, real Ed25519 signatures, the local Solana VM and a temporary SQLite file. The late response case must stop before signing. The test substitutes local hardware evidence and RPC responses. It checks recipient balances, rejected claims, encrypted recovery after ledger restarts and receipts. No funds move on Solana. Run the [contention benchmark](../../../scripts/order-contention) to exercise concurrent processes and the [Chromium check](../../../scripts/browser-check) to test the packaged browser imports.
