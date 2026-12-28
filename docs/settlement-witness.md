# Require two Solana records before credit

A merchant can require a second provider to agree with the SDK's mainnet reader before recording a SOL or USDC payment. This option first shipped in the 0.31.0-rc.7 source preview. Configure it when you open the store on **every server that can claim orders**.

## Configure a second reader

Use an HTTPS endpoint you control or trust, from a different provider. Keep the URL in server configuration. Never take an endpoint from a customer. Obtain consent for the additional lookup. The provider sees the public transaction ID, your server's connection and the timing of the request. The reader does not send the private review, signing challenge or merchant order.

For [SQLite](order-store.md), open a provisioned file.

```js
import {
  createSettlementReader,
  openPaymentOrderStore,
} from "@qavvi/capsules/order-store";

const settlementWitness = createSettlementReader({
  endpoint: process.env.SECOND_SOLANA_RPC,
  fetcher: fetch,
});
const orders = openPaymentOrderStore({
  path: "/srv/merchant/orders.sqlite",
  settlementWitness,
});
```

For [PostgreSQL](postgres-store.md), supply the existing writer pool.

```js
import {
  createSettlementReader,
  openPostgresPaymentOrderStore,
} from "@qavvi/capsules/postgres-store";

export function openOrders(pool, endpoint) {
  return openPostgresPaymentOrderStore({
    pool,
    settlementWitness: createSettlementReader({ endpoint, fetcher: fetch }),
  });
}
```

Omitting `settlementWitness` selects the original single-reader policy. Passing an invalid value, including explicit `undefined`, fails setup. Create the reader unconditionally if your policy requires it. The setting belongs to the running process. A previous credit has no stored witness flag. Do not infer how an older payment was checked from the current configuration.

## What happens on a claim

1. The normal verifier checks the signed hardware review, wallet signature, order, fee limit, slot window and finalized payment on its fixed mainnet reader. A primary failure stops the check.
2. The second reader checks the mainnet genesis hash, then asks for that same finalized transaction. Each request has a ten-second deadline. The built-in adapter refuses redirects and limits JSON responses to 32 KiB.
3. The SDK checks the signed bytes, execution result, slot, fee and required balance changes. For USDC it also checks the token accounts, owners, mint, decimals and exact units.
4. Only a match proceeds to the usual database checks. The store reads the order again, enforces the deadline and guards against duplicate credits. It holds no database transaction across either network read. `reconcile` also requires a match and never creates a credit.

In this source revision, both payment readers reject conflicting `signature` or `transactionId` fields even if the signed transaction and balances match. A provider can omit both fields. A second reader that returns a conflicting label or an extra RPC envelope inside the result triggers `QAVVI_SETTLEMENT_DISAGREEMENT`.

## Handle an unresolved claim

| Error code | Next step |
| --- | --- |
| `QAVVI_NOT_FINALIZED` | Check the original payment status. The primary has no finalized result yet. |
| `QAVVI_SETTLEMENT_UNAVAILABLE` | The second lookup failed or has no record yet. Keep the order on hold and check the original evidence later. |
| `QAVVI_SETTLEMENT_DISAGREEMENT` | The chain or payment evidence is inconsistent. Hold fulfillment for manual review. |

A failed check cannot reverse an earlier credit or establish that the customer did not pay. Read `status(id, expected)` first. After the automatic credit window, use `reconcile` with the original evidence. Never ask the customer to sign or send again because a lookup failed.

Two providers may share data sources. Matching records corroborate the payment facts. They do not prove validator consensus or verify an independent finality certificate.
