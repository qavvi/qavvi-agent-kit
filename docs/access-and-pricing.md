# Access and payment authorization

Discovery and quotes do not require a wallet. Providers set their prices. Protected checkout supports exact USDC payments on Qavvi’s configured Solana network; the website wallet flow uses Solana mainnet. Unsupported terms are rejected before payment submission.

1. Prepare and approve an unpaid request. It may share input with the provider to obtain its live price.
2. An HTTP 402 returns a fresh `data.review` containing the exact payment terms. The first review is consumed.
3. Display the payment review. An external wallet signs the x402 transaction for those terms, then signs `paymentConsentMessage(review, paymentSignature)` as UTF-8 bytes. Encode the message signature as base64.
4. Submit once with `client.pay(review, {approved: true, paymentSignature, checkoutAuthorization: {wallet, signature}})`. The kit never signs or automatically retries.
5. Use `client.reviewStatus(review.reviewToken)` to check the recorded outcome. Use `client.revoke(review.reviewToken)` to cancel before dispatch.

```js
import { createClient, paymentConsentMessage } from 'qavvi-agent-kit';
const client = createClient();
// review comes from the 402 response. paymentSignature is created by an x402 wallet client.
const message = paymentConsentMessage(review, paymentSignature);
// Show the review, then sign the exact UTF-8 message with the same wallet as the payment.
// Never supply an agent with a wallet private key.
```

CLI callers can save the fresh review with `--out-payment-review payment-review.json`. Submit it with `--review-file payment-review.json --approve --payment-file signed-payment.txt --authorization-file checkout-authorization.json`. The authorization JSON contains `wallet` and a base64 `signature` of the checkout message. `node bin/qavvi.mjs cancel payment-review.json` revokes it; `status` retrieves the recorded state.

Keep signed payloads, review tokens and account credentials out of logs and commits. Qavvi takes no percentage of the service price. Network/account setup fees can apply. A response receipt is not an answer-quality guarantee, refund promise or independently confirmed native-provider settlement. The separate token treasury is outside this checkout protocol.
