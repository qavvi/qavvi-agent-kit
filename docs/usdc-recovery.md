# Recover a signed USDC payment

If a checkout closes during submission, recover the original wallet signature and review instead of asking for another payment. The SDK can check the payment against the exact order without sending it again.

Use an SDK build that includes these exports in `@qavvi/capsules/usdc`. In the Agent Kit checkout, use `qavvi-agent-kit/solana/usdc`.

## Save the record before submission

After [wallet approval](usdc-guard.md), pass the guard’s private review and the original signed bytes to `createUsdcPaymentRecovery`. Ask the customer for a unique passphrase of at least 12 characters on one line. Keep the passphrase separate from the file.

```js
import { createUsdcPaymentRecovery } from "@qavvi/capsules/usdc";

export async function savePayment(guard, signedTransaction, passphrase, saveLocally) {
  const archive = await createUsdcPaymentRecovery({
    review: guard.review, signedTransaction, passphrase,
  });
  await saveLocally(JSON.stringify(archive));
}
```

The SDK checks the pinned hardware evidence, ML-DSA-65 review, exact USDC transfer and Ed25519 wallet signature. It encrypts the review and signature with the existing Capsule archive codec. The header contains a version, salt, initialization vector and ciphertext. The authenticated version is `qavvi-encrypted-mainnet-usdc-payment-v1`. [SOL recovery files](mainnet-payments.md#save-one-encrypted-payment-file-for-recovery) use a different version and separate functions.

Use durable private storage. Stop before submitting if saving fails. Recheck blockhash validity and expiry after saving. **Anyone holding the file and passphrase can reconstruct the signed transaction and may broadcast it while its blockhash is valid.** The archive contains no wallet key.

## Inspect without contacting Solana

```js
import { unlockUsdcPaymentRecovery } from "@qavvi/capsules/usdc";

export function openPayment(archive, passphrase) {
  return unlockUsdcPaymentRecovery({ archive, passphrase });
}
```

Pass the parsed JSON object as `archive`. The SDK opens it locally and requests public hardware verification data. It returns a private, read-only `{ review, signature }` only after the evidence matches. The review includes wallet addresses, amount, message and private opening. Keep these out of logs, URLs and analytics. Successful unlock leaves the settlement outcome unknown.

## Verify the original order

Load the exact terms issued before signing from a trusted order record. Preserve the original 216-byte message as a `Uint8Array` and the original challenge independently of the archive. Use a raw USDC amount string, such as `"12500000"` for 12.50 USDC, and a separate network fee limit in SOL lamports.

```js
import { verifyUsdcPaymentRecovery } from "@qavvi/capsules/usdc";

export function checkPayment(archive, passphrase, order) {
  return verifyUsdcPaymentRecovery({
    archive, passphrase,
    expectedMessage: order.message,
    expectedChallenge: order.challenge,
    sender: order.sender,
    recipient: order.recipient,
    amount: order.amount,
    maxFeeLamports: order.maxFeeLamports,
  });
}
```

The verifier authenticates the evidence and matches those terms before sharing the transaction ID with the fixed Solana mainnet RPC. It checks the [finalized transaction](https://solana.com/docs/rpc/http/gettransaction), exact signed bytes, both token balance changes and fee limit. It relies on RPC for finality and balance data. The returned summary includes the slot, fee and verification status and omits the addresses, signature and amount.

On `QAVVI_NOT_FINALIZED`, the outcome is unknown. Recheck the original signature later and consult the merchant’s order status. Never automatically sign or submit a replacement. Recovery grants no signing authority and never credits an order. Merchants should use the [separate settlement and credit checks](usdc-settlement.md) with their own order ledger.
