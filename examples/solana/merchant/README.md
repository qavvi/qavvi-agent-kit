# Merchant payment handlers

Add a reviewed SOL or USDC payment to an existing Node.js 24 application. The example accepts Web `Request` objects and returns `Response` objects. It starts no listener, holds no wallet keys and never submits a transaction.

## Run offline

```sh
node examples/solana/merchant/offline.mjs
```

Run from the Agent Kit checkout. The handlers are in this repository. Both tests exercise the HTTP flow using an in-memory test double. They perform no hardware, signature or network verification. For the full SQLite and signed fixture tests, run `node --test tests/capsule-merchant-example.test.mjs tests/capsule-order-store.test.mjs` in the Agent Kit checkout.

## Mount in your app

Use Node.js 24.22.1 or later on macOS or Linux and **`@qavvi/capsules` 0.31.0-rc.4 or later**. The handler requires `store.status(id, expected)` to confirm the stored order matches the current customer’s payment terms. It rejects existing rows without `termsMatched: true`, including responses from older SDKs.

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

## Call from the same origin

```js
export function paymentApi(id, csrf) {
  return async function post(action, fields = {}) {
    const response = await fetch("/payments/" + action, {
      method: "POST",
      credentials: "same-origin",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({ ...fields, id }),
    });
    return { code: response.status, data: await response.json() };
  };
}
```

Every request includes only `id` plus the fields listed below. The server resolves the amount, recipient, asset and fee limit.

| Action | Extra fields | Result |
| --- | --- | --- |
| `create` | None | `201` with payment terms and base64 message |
| `consume` | `challenge`, `expiresAt` | `200` with `consumed: true` for one signing attempt |
| `status` | None | Local order state and deadlines |
| `claim` | `review`, `signature` | `200` with a paid receipt after verification and durable credit |
| `reconcile` | `review`, `signature` | Read-only historical match, even after the local deadline. Never authorizes credit |
| `receipt` | None | Paid order ID, asset, public signature, Explorer link, slot, fee and credit time |

Decode `payment.message` with `Uint8Array.from(atob(payment.message), c => c.charCodeAt(0))` before calling the [SOL guard](../../../docs/mainnet-payments.md) or [USDC guard](../../../docs/usdc-guard.md). Pass the guard’s deadline unchanged to the signing callback.

```js
const post = paymentApi(orderId, sessionCsrf);
async function consume(challenge, expiresAt) {
  const { code, data } = await post("consume", { challenge, expiresAt });
  return code === 200 && data.consumed === true;
}
```

After your wallet flow returns a public transaction ID, send that ID as `signature` alongside the original private review to `claim`. A `202` response means finalization is still unconfirmed. After any timeout or `409`, check `status` before taking action. Never retry signing or submitting automatically. The receipt is a merchant record. The Explorer link shows the public Solana transaction. [Reconciliation](../../../docs/order-store.md#check-late-evidence-without-issuing-a-credit) checks the hardware review and matching RPC record without creating a credit.


## Reproduce the integration tests

After `npm ci --ignore-scripts` in the repository, point `NODE_PATH` at a separate directory containing `litesvm@1.6.4` and `@solana/kit@8.7.0`. Run `node --test tests/merchant-rehearsal.test.mjs` and check that both tests ran. Without the optional dependencies Node reports skips.

Each test uses an ephemeral wallet, real Ed25519 signatures, the local Solana VM and a temporary SQLite file. The test substitutes local hardware evidence and RPC responses. It checks recipient balances, rejected claims, ledger restarts and receipts. No funds move on Solana. Run the [contention benchmark](../../../scripts/order-contention) to exercise concurrent processes and the [Chromium check](../../../scripts/browser-check) to test the packaged browser imports.
