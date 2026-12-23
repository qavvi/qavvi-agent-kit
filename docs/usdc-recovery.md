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

## From the terminal

The [Capsules SDK](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/README.md#install-the-solana-sdk) includes `qavvi-recover-usdc`. On macOS or Linux, start with the offline inspection.

```sh
npx --no-install qavvi-recover-usdc payment.json --passphrase-file /private/path/phrase
```

This decrypts the archive locally and checks that the wallet signed the saved USDC transfer. A successful inspection leaves the hardware, merchant order and settlement unchecked. It does not print the transaction ID, addresses, amount, phrase or review.

For a settlement check, obtain the original order from the merchant's trusted system. Do not reconstruct it from the archive under review. Store the following six fields in a single JSON object. Each value is a string.

| Field | Source |
| --- | --- |
| `expectedMessage` | Original unsigned 216-byte message, in standard base64 |
| `expectedChallenge` | Original review challenge in 64 lowercase hex characters |
| `sender`, `recipient` | Original Solana owner addresses |
| `amount` | Exact integer amount in millionths of one USDC |
| `maxFeeLamports` | Original fee limit in lamports |

```sh
npx --no-install qavvi-recover-usdc payment.json --passphrase-file /private/path/phrase \
  --verify --order /private/path/order.json
```

Verification can retrieve public Intel verification data through Qavvi. The mainnet RPC receives the transaction signature to look up settlement. A match uses that provider's finalized record. It does not establish consensus independently. The command never signs, submits, credits an order or retries a payment.

Use regular files with one hard link and no symbolic links. The order and phrase must belong to you and use mode `0400` or `0600`. Keep them outside the checkout and logs. Store the phrase as one UTF-8 line, with an optional trailing newline. The archive limit is 96 KiB. The phrase file and order are each limited to 4 KiB. Use plain JSON field names with no duplicate keys or additional fields.

Exit 0 means the requested checks passed. Exit 2 means finalization is still unknown. Recheck the existing payment before taking further action. Other failures exit 1. Never treat a failed check as permission to pay again.
