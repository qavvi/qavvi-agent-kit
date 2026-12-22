# Review and sign a USDC payment

Use `@qavvi/capsules/usdc` to compare a payment with your order before a connected wallet signs. In the Agent Kit checkout, import `qavvi-agent-kit/solana/usdc`. The SDK verifies the Intel TDX hardware and ML-DSA-65 review. The wallet signs the exact transaction with Ed25519. Your app controls submission.

This flow accepts [Circle’s native Solana USDC](https://developers.circle.com/stablecoins/usdc-contract-addresses) and one v0 classic SPL [TransferChecked](https://solana.com/docs/tokens/basics/transfer-tokens). Both ordinary wallet owners need existing associated token accounts. The sender also needs SOL for the fee. This flow excludes account creation, delegated accounts, other mints, Token-2022, extra instructions and address lookup tables.

### Try a review from this checkout

This feature is available in source. From the repository root on Node 24.22.1 or later, run `npm ci --ignore-scripts` and `npm run capsules:usdc`. For an application install, run `npm run capsules:pack` and install the resulting local archive. The public 0.30.1 package predates USDC checkout.

The command reads a fresh blockhash and checks a hardware review of a 1 USDC message with example owners. It never connects a wallet or checks balances. No funds move. For project billing, configure `QAVVI_API_KEY` in a trusted server environment. Server code can also call `reviewProjectUsdcPayment(options, apiKey)` from `@qavvi/capsules/payment/server`. Keep this key out of the browser.

## 1. Prepare the order

Start on your server with the selected payer, your own recipient, the price from your order and a fresh mainnet blockhash. Use strings for every amount. One USDC is `"1000000"` raw units. Fee limits are in SOL lamports.

```js
import { randomBytes } from "node:crypto";
import {
  createMainnetUsdcPayment,
  parseUsdcAmount,
} from "@qavvi/capsules/usdc";

export function prepareOrder({ sender, recipient, price, recentBlockhash }) {
  const amount = parseUsdcAmount(price); // "12.50" becomes "12500000"
  const message = createMainnetUsdcPayment({
    sender, recipient, amount, recentBlockhash,
  });
  return {
    sender, recipient, amount, message,
    challenge: randomBytes(32).toString("hex"),
    maxFeeLamports: "5000",
  };
}
```

The fee limit is an example. Persist the [independent order terms](usdc-settlement.md#keep-the-order-independent), slot window and expiry before returning the checkout. Give both the message bytes and challenge separate unique constraints. The challenge binds the review to the order but does not appear in the transaction. A repeated payment with the same blockhash can produce identical bytes.

## 2. Review the unsigned message

Use the original selected [Wallet Standard account](capsule-wallet.md) and the expected terms from the authenticated order. Decode the message to a 216-byte `Uint8Array`. Use the [browser setup for TDX](capsule-tdx.md) when bundling the SDK.

```js
import { reviewMainnetUsdcPayment } from "@qavvi/capsules/usdc";

export async function reviewOrder(order, account) {
  if (account.address !== order.sender) throw Error("Wrong wallet account");
  const { sender, recipient, amount, message, challenge } = order;
  return reviewMainnetUsdcPayment({
    sender, recipient, amount, message, challenge,
  });
}
```

The SDK rejects a mismatched owner, mint, decimal count or amount locally. It checks hardware evidence against the release pins before sending the encrypted request. If the review succeeds, the guard exposes `transfer`, `workerPin`, `expiresAt`, the private `review` and a one-use `sign` function.

## 3. Ask permission, then sign once

Call this handler from a customer action. Supply a trusted mainnet connection that implements `getGenesisHash`, `isBlockhashValid` and `getMultipleAccountsInfoAndContext`. The [RPC callback](capsule-wallet.md#rpc-callback) returns the parsed result for each method.

```js
import { formatUsdcAmount } from "@qavvi/capsules/usdc";

export async function requestSignature(guard, {
  wallet, account, connection, rpc, maxFeeLamports, askToShare, askToPay, consume,
}) {
  return guard.sign({
    wallet, account, connection, consume,
    preflight: { rpc, maxFeeLamports, allowDisclosure: askToShare },
    confirm({ transfer, preflight }) {
      return askToPay({
        sender: transfer.sender,
        recipient: transfer.recipient,
        usdc: formatUsdcAmount(transfer.amount),
        feeLamports: preflight.feeLamports,
      });
    },
  });
}
```

- `askToShare(review, details)` must obtain explicit consent. Identify the RPC operators who will receive the mint, token account addresses, message and unsigned transaction. Returning anything except `true` stops signing before the first RPC call.
- `askToPay` shows the wallet owners, exact USDC amount and SOL fee. Return `true` only after separate payment approval. The SDK checks token accounts before and after approval. It rejects frozen, delegated or mismatched accounts and insufficient funds.
- `consume(challenge, expiresAt)` must atomically mark the matching issued challenge consumed on your server. Verify the authenticated order and both deadlines against the server clock. Set `consumed_at` once and return `true` only after commit. This reserves one signing attempt across sessions. The merchant credits the order separately.

The SDK checks the quoted fee and simulates the unsigned transaction twice. A change in the quote, failed simulation or account switch stops the handoff. Each guard allows one attempt, even if the customer declines.

## 4. Reconcile the payment

The returned bytes are signed and can be submitted by anyone who receives them before expiry. Keep them private. Save the base58 signature from `signedBytes.subarray(1, 65)` before submitting once. A [successful RPC submission](https://solana.com/docs/rpc/http/sendtransaction) does not guarantee settlement. Reconcile an uncertain result by signature before considering any replacement.

**The review contains the cleartext payment and private opening.** With the customer’s permission, share it only with your trusted merchant over an authenticated encrypted channel. Keep it out of logs, analytics and URLs. Settlement on Solana is public. Follow [Verify and credit a USDC order](usdc-settlement.md) to check final balances and credit once.
