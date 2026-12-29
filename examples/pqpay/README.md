# Verify a PQPay payment with Qavvi

A buyer paid **1,000,000 test lamports** for a Solana snapshot. Why did the recipient's balance go up by only **990,000**? The recipient also paid the **10,000** lamport network fee.

Replay [PQ402's public payment](https://pq402.com/proof) on your own computer. The [PQ402 SDK](https://www.npmjs.com/package/@pq402xyz/sdk/v/0.11.0) checks the receipt against its trusted signing key. Qavvi decodes the same signed transfer and reconstructs the balance changes from the instructions, reported starting balances and fee. A one-lamport discrepancy fails the check even if the total still balances.

## Run it

Use Node 22.22 or 24.22 on macOS or Linux in the root of a Qavvi Agent Kit checkout. No wallet, API key or funds required.

```sh
npm ci --ignore-scripts --no-audit --no-fund
cd examples/pqpay
npm ci --ignore-scripts --no-audit --no-fund
npm run proof
npm test
```

Once dependencies are installed, both checks run offline. The example uses the Capsules code in this checkout and a separate lockfile for `@pq402xyz/sdk@0.11.0`. It does not load the optional PQ402 Bridge review adapter or add PQ402 to your application's dependencies.

| Evidence | What passes |
| --- | --- |
| HTTP 402 response | The resource, recipient and amount match the expected payment and the signed receipt. Both SOL asset names describe the same offer. |
| Signed transaction | Both libraries verify the buyer and fee payer's ML-DSA-44 signatures. The transaction IDs agree. |
| Signed receipt | PQ402's ML-DSA-65 signature verifies under the hosted key trusted by its SDK. The receipt names this exact transaction. |
| Saved RPC responses | The reported success, slot 2,148,457, timestamp, padded transaction ID in the block listing and balance changes agree. |

The recording is from Solana **Edgenet**. A receipt signs payment details. It cannot authenticate the returned data or prove that a customer received it. The archive reports finalization, but validator consensus is outside this check. The verifier always returns `finalityVerified: false` and `authorizesCredit: false`.

## Recover a dropped receipt offline

Run `npm run recover` on macOS or Linux. One Node process saves the prepared request, calls SDK `sendPayment` once against a mock merchant and loses the response. After that process exits, a second process reloads the saved request and asks for the receipt with SDK `recoverReceipt`. The temporary directory is removed when the command finishes.

To inspect the two steps separately, choose a new directory inside a trusted local folder.

```sh
node recover.mjs drop ./attempt
node recover.mjs resume ./attempt
```

The first command reserves the directory exclusively with mode `0700`. It saves the buyer's request and a separate mock merchant record with mode `0600`. The merchant records one simulated fulfillment before dropping the response. A second `drop` in the same directory fails. Repeating `resume` only reads those records. Keep the directory until you finish the manual replay, then remove it.

The buyer checks the exact request against the pinned fixture. Recovery verifies the trusted receipt key, transaction ID, payer, recipient, resource, asset and amount. Qavvi replays the saved transaction against the archived RPC response. Missing or inconsistent evidence stops recovery without another purchase or delivery.

This demo adapts [PQ402 Core's recovery example](https://github.com/qavvi/qavvi-agent-kit/pull/6). It uses the public, already co-signed transaction. The merchant, recovery endpoint and RPC are all mocked. No wallet, signing, network traffic or funds are involved. The files are unencrypted and intended only for this public recording. This example cannot establish consensus, delivery or permission to grant credit.

## Compare with the network

Run these separately from `examples/pqpay`. Both are read-only.

```sh
npm run proof -- --live
npm run quote
```

* **Edgenet payment.** The first command verifies the public archive, then compares its entire transaction result with a fresh, finalized read at the fixed Edgenet RPC. It checks the expected genesis before and after the read. A cluster reset, changed record or pruned history fails the comparison. The offline command still works. An RPC match is one provider's observation.
* **Mainnet price.** The second command makes one unpaid GET to [PQ402's Solana snapshot endpoint](https://pq402.com/api/v1/paid/mainnet/solana-snapshot). It checks the HTTP 402 header against the body, verifies the order digest and matches the recipient, 0.0001 SOL price, receipt key and signing requirements against [local policy](quote.mjs). Mainnet Bridge uses Ed25519 for the transfer and ML-DSA-65 for authorization and the receipt. The quote is unsigned. No payment is attempted, and the client never retries a paid request.

## Reuse the offline check

```js
import { readFileSync } from "node:fs";
import { publicPayment, verifyPQPayProof } from "./proof.mjs";

const bytes = readFileSync("./fixtures/payment.json");
const result = verifyPQPayProof(bytes, publicPayment);
console.log(result.transactionId, result.balanceReplayVerified);
```

For another compatible capture, supply your own trusted `sha256`, `transactionId`, `payer`, `payTo`, `resource` and `amountLamports` strings. Keep the original file digest separately when accepting the archive. A digest calculated from an untrusted submission cannot establish its origin. Read at most 128 KiB of original UTF-8 JSON. The verifier accepts the hosted two-signer Edgenet SOL format captured here, with the recipient paying the fee. It rejects other formats, duplicate fields, lossy numbers and unknown signing profiles. Keep private captures off public repositories.

The [recording](fixtures/payment.json) is an unchanged copy of [PQ402's fixture](https://github.com/pq402/pq402/blob/0f4bf00682764abeac5739a5c6b85ef6485ad322/apps/web/public/proof/payment.json) under [their MIT license](fixtures/LICENSE). Its SHA-256 is `9d1a1a7be05494ed49960c16795de7225ed9f77920c9cb7c29af109b0c428b8e`. This is an independent interoperability example maintained by Qavvi.
