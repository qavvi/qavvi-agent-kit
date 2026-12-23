# Compare a payment with a second Solana reader

For automatic enforcement when a payment is claimed, [configure the order store](../../../docs/settlement-witness.md). The standalone check below never credits an order.

Run this optional check in the Agent Kit checkout on a trusted Node.js server. It shares the SDK’s internal settlement checks. Keep the example and SDK sources on the same release.

```js
import { createMerchantReader } from "./reader.mjs";
import { createPaymentCorroborator } from "./corroborate.mjs";

export function configurePaymentCheck(endpoint) {
  // Choose the second mainnet provider in trusted server configuration.
  const reader = createMerchantReader({ endpoint, fetcher: fetch });
  const corroborate = createPaymentCorroborator(reader);

  return function checkPayment(order, review, signature) {
    return corroborate({
      asset: order.asset,
      payment: {
        review,
        expectedSignature: signature,
        expectedMessage: order.payment.message,
        expectedChallenge: order.payment.challenge,
        sender: order.payment.sender,
        recipient: order.payment.recipient,
        maxFeeLamports: order.maxFeeLamports,
        ...(order.asset === "SOL"
          ? { lamports: order.payment.lamports }
          : { amount: order.payment.amount }),
      },
    });
  };
}
```

Use the original order returned by the store’s `create` call. Supply its unsigned message as a `Uint8Array` and its exact integer amount as a decimal string. The payer supplies only the private review and public transaction signature. Obtain consent for both lookups. Keep the provider URL, review, signature and order details out of logs.

The SDK checks the hardware review, wallet signature, checkout terms and finalized record on its fixed mainnet reader. Only after that succeeds does the second reader check the mainnet genesis hash. If it matches, the reader receives the public transaction ID and requests the finalized base64 record. Each secondary read has a ten-second deadline and runs at most once.

| State                   | Meaning                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `matched`               | Both records agree on the exact signed bytes, successful execution, slot, fee and required balance changes. USDC also checks the mint, owners, token accounts, precision and raw movements. |
| `primary_unverified`    | The SDK could not verify the payment or its input. No secondary request was made.                                                                                                           |
| `secondary_unavailable` | The second reader timed out, failed or returned no finalized transaction.                                                                                                                   |
| `disagreement`          | The second network or record failed validation or differs from the verified payment.                                                                                                        |

Only a match returns the asset, slot and fee in lamports. Every result has `authorizesCredit: false`. A merchant must separately enforce order deadlines, the slot window, replay protection and durable credit. Keep ambiguous payments on hold. Never retry signing or submission based on this check.

Two origins may share an operator or upstream data source. This comparison checks balance changes and payment facts. It cannot prove consensus, independent provider control or identical starting balances. To reproduce the offline tests, run `node --test tests/capsule-merchant-corroborate.test.mjs`.
