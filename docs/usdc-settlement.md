# Verify and credit a USDC order

A merchant can check that a reviewed payment moved the exact USDC amount into the intended account. Use `verifyMainnetUsdcPayment` for a read-only check or `claimMainnetUsdcPayment` to verify and then attempt one credit in your database. Neither function signs or sends a transaction.

This profile accepts one canonical v0 [TransferChecked](https://solana.com/docs/tokens/basics/transfer-tokens) from the payer to the merchant. It pins the classic SPL Token program, [Circle’s native Solana USDC mint](https://developers.circle.com/stablecoins/usdc-contract-addresses) (`EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`) and [six decimals](https://solana.com/developers/docs/payments/how-payments-work). Both ordinary Ed25519 wallet owners must already have USDC associated token accounts. Other mints, delegated signing, account creation, extra instructions and lookup tables are outside this profile.

## Keep the order independent

Use the [wallet integration](usdc-guard.md) to prepare the message, request hardware review and obtain approval. Before returning a checkout to the payer, store the following on the server.

- Order ID, authenticated customer, payer and recipient wallet addresses.
- Exact USDC amount as a raw positive integer string. For 12.50 USDC use `"12500000"`. The fee limit is a separate positive integer string in SOL lamports.
- Exact unsigned 216-byte v0 message and a fresh 32-byte challenge in lowercase hex.
- First and last eligible settlement slots, a signing deadline and a settlement deadline.

Enforce separate unique constraints on the message bytes and challenge. The challenge binds the Capsule review to this order. The on-chain instruction omits it. Identical transfers with the same blockhash produce identical bytes, so wait for a fresh blockhash if a new checkout collides. Preserve completed and expired order records to prevent reuse.

Request only the transaction signature and private review from the payer. **The review contains cleartext payment details and the private opening.** Obtain consent and transmit it over an authenticated, encrypted channel to the trusted merchant. Limit request sizes, authenticate the order owner and keep the review out of logs, analytics and URLs. Never request wallet keys.

## Check the payment

Use an SDK build that exports `@qavvi/capsules/usdc`. In the Agent Kit checkout the equivalent import is `qavvi-agent-kit/solana/usdc`.

```js
import {
  verifyMainnetUsdcPayment,
  claimMainnetUsdcPayment,
} from "@qavvi/capsules/usdc";

function evidence(order, { review, signature }) {
  return {
    review,
    expectedSignature: signature,
    expectedMessage: order.message,
    expectedChallenge: order.challenge,
    sender: order.sender,
    recipient: order.recipient,
    amount: order.amount,
    maxFeeLamports: order.maxFeeLamports,
  };
}

export function inspectPayment(order, submission) {
  return verifyMainnetUsdcPayment(evidence(order, submission));
}

export function settleOrder(order, submission, creditOnce) {
  const terms = evidence(order, submission);
  const id = order.id;
  const message = new Uint8Array(terms.expectedMessage);
  return claimMainnetUsdcPayment({
    ...terms,
    claim: payment => creditOnce(id, message, terms.maxFeeLamports, payment),
  });
}
```

For fulfillment call `settleOrder` directly. It checks the SDK’s pinned hardware identity, ML-DSA-65 review, exact challenge and policy, wallet signature, signed bytes, fee cap and both token account changes. It returns a frozen settlement record with `kind: "spl-transfer"`, addresses, mint, decimal count, raw amount, slot, fee, signature and hardware status. The callback also receives the challenge.

The SDK fetches public attestation collateral and sends the transaction ID to its fixed Solana mainnet RPC. The public [finalized transaction record](https://solana.com/docs/rpc/http/gettransaction) supplies the execution result, slot and balances. A match relies on that RPC and cannot independently prove consensus or the relative timing of the review and wallet signature.

## Commit one credit

Implement `creditOnce` in one durable transaction. Match the immutable order terms again, require an unexpired order and a previously consumed signing challenge, and enforce a unique signature across orders. The following conditional update illustrates an order table dedicated to USDC. Bind parameters from the authenticated order, the verified callback and the server clock.

```sql
UPDATE usdc_orders
SET signature = :signature, settled_slot = :slot
WHERE id = :id AND signature IS NULL
  AND challenge = :challenge AND message = :message
  AND sender = :sender AND recipient = :recipient
  AND amount = :amount AND max_fee = :max_fee
  AND consumed_at IS NOT NULL AND settle_by > :now
  AND :slot BETWEEN first_slot AND last_slot;
```

Credit only if exactly one row changed. If an external service performs fulfillment, enqueue a uniquely keyed order event in the same transaction. Return literal `true` only after commit. The SDK invokes the callback at most once per call. Your unique constraints and conditional update protect against concurrent requests and retries across sessions.

If the RPC returns no finalized record, the SDK throws `QAVVI_NOT_FINALIZED`. Leave the order pending and repeat only the read-only lookup later. If a claim times out, reconcile the database before proceeding. Never automatically request a second payment.

## Test offline

Run `node --test tests/capsule-usdc-settlement.test.mjs` from the Agent Kit checkout with Node.js 24.22.1. The tests compare the pinned token with an archived mainnet mint account, create local signed Capsule reviews, simulate hardware evidence and RPC responses, and check concurrent credits and replay after a SQLite restart. They move no funds and establish no live mainnet settlement.
