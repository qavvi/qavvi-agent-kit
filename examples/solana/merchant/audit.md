# Audit merchant credits

Use [audit.mjs](audit.mjs) in a private Node.js 24 back office. Pass the same open SQLite or PostgreSQL store as the [merchant handler](handler.mjs) and a trusted list of 1 to 1,000 original orders. The example uses `bs58@6.0.0` and the store’s `status(id, expected)` API.

```js
import { auditMerchantOrders } from "./audit.mjs";

export async function checkBatch(store, orders) {
  const report = await auditMerchantOrders({ store, orders });
  if (report.totals === null) return { issues: report.issues };
  return {
    solLamports: report.totals.SOL.creditedUnits,
    usdcMicros: report.totals.USDC.creditedUnits,
    issues: report.issues,
  };
}
```

Supply exactly the server-owned `subject`, `id`, `asset`, `sender`, `recipient`, `maxFeeLamports`, optional original `slotWindow` and either `lamports` for SOL or `amount` for USDC. Use decimal integer strings for amounts and fee ceilings. The handler scopes order IDs to each customer. Never pass session tokens, signatures or private reviews.

Each issue gives a one-based input row and a reason. Missing orders, mismatched terms, unavailable reads, invalid records or repeated order or transaction IDs suppress all totals. Valid open, pending, expired and reconciliation rows count as uncredited. A missing credit does not establish that a payment failed. Check the original order before taking any action.

Amounts are exact integer strings. Each asset reports its own recorded network fees in SOL lamports, separately from credited amounts. Keep the report private. It omits IDs and addresses but can reveal small-batch values.

The helper reads orders sequentially. It cannot detect duplicates outside the supplied batch, establish a single database snapshot, reverify a transfer on Solana or authorize fulfillment. Run the offline checks with `node --test tests/capsule-merchant-audit.test.mjs` in the Agent Kit checkout.
