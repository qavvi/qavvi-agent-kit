# Review a SOL payment in React

The React hook checks one unsigned v0 SOL transfer against an independently supplied sender, recipient, amount and challenge. The browser verifies an Intel TDX worker, encrypts the message for it and checks the ML-DSA-65 signature on the returned review. The user’s wallet authorizes the public mainnet payment separately with Ed25519.

## Run the sample without a wallet

Use Node.js 24.22.1 or later on macOS or Linux. From the root of the [Agent Kit checkout](https://github.com/qavvi/qavvi-agent-kit), build a local SDK archive and start the [React example](https://github.com/qavvi/qavvi-agent-kit/tree/main/examples/react).

```sh
npm ci --ignore-scripts
npm run capsules:pack
cd examples/react
npm install --ignore-scripts --no-package-lock
npm run dev
```

Open the local URL Vite prints and select **Run hardware review**. Expect a verified amount of 1,000,000 lamports, a signing key fingerprint and an expiry time. The review service is live. The example uses public sample accounts and a placeholder blockhash. It never connects a wallet, requests a signature, calls a Solana RPC or sends SOL.

## Add the hook to your app

Install the SDK in a React 18.2 or 19 client project. Check the downloaded archive against a [separately trusted checksum](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/solana-capsules.sha256) and commit your lockfile.

```sh
npm install --ignore-scripts https://qavvi.xyz/sdk/qavvi-capsules-0.30.0.tgz buffer@6.0.3
```

Bundle the browser version of `buffer` for the Intel verifier. In Vite, set `resolve: { alias: { buffer: "buffer/" } }`. Serve the app over HTTPS or localhost. Allow connections to `https://qavvi.xyz` in your content security policy.

```tsx
"use client";

import { usePaymentReview } from "@qavvi/capsules/react"
import type { ReviewMainnetPaymentOptions } from "@qavvi/capsules/payment"

export function Review({ checkout }: { checkout: ReviewMainnetPaymentOptions }) {
  const { status, guard, review, reset } = usePaymentReview()
  return (
    <>
      <button disabled={status === "reviewing"} onClick={() => void review(checkout)}>
        Review payment
      </button>
      <button onClick={reset}>Clear</button>
      <p role="status">{status}</p>
      {guard && <p>{guard.transfer.lamports} lamports to {guard.transfer.recipient}</p>}
    </>
  )
}
```

Mount this component with `key={checkout.challenge}`. Issue a fresh checkout whenever the selected account, recipient, amount, blockhash or order changes. Provide a 152-byte unsigned message as a `Uint8Array`, both expected addresses, the positive amount in lamports as a decimal string and a fresh server-issued challenge of 32 random bytes encoded as lowercase hex. Obtain expected terms independently of the message.

| Status | Behavior |
| --- | --- |
| idle | Nothing is sent on mount or render. |
| reviewing | An explicit call to `review(checkout)` started a check. New requests replace older ones. |
| ready | The signature matches the message and terms. Only this state exposes a guard. |
| error | Verification failed. No signing handle is available. Start again with a fresh checkout. |
| expired | The review deadline passed. The blockhash can expire sooner. |
| used | A signing attempt started. It may still be pending or the user may have declined it. |

The promise from `review` settles without returning a guard. Read the new status after React renders. Clearing or replacing a review invalidates its signing handle and ignores any late response. Unmounting does the same. An already opened wallet prompt or dispatched network request cannot be recalled.

To request a signature, call `guard.sign(options)` from a separate user action. Follow the [payment guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/mainnet-payments.md) for Wallet Standard callbacks, consent before RPC simulation, confirmation of fees, durable challenge consumption and post-payment verification. The guard returns signed bytes once. It never broadcasts. Keep the private review, checkout contents and signed bytes out of logs, analytics, query strings and public storage.

## Optional project usage in Node.js

Browser reviews require no project key. Keep credentials on a trusted server. For a server-side review of a payment your backend already knows, provision a project key with review access through your secret manager. With `QAVVI_API_KEY` set in that process, `qavvi-check-payment` can test the integration using example accounts. To use the server API directly:

```js
import { reviewProjectPayment } from "@qavvi/capsules/payment/server"

const guard = await reviewProjectPayment(checkout, process.env.QAVVI_API_KEY)
```

This Node-only entry point sends the key in the `X-Qavvi-Key` header on two pinned POST paths, `/api/solana/v1/tdx/attest` and `/api/solana/v1/tdx/review`, at `https://qavvi.xyz`. It rejects redirects and never sends the key to the collateral endpoint or a Solana RPC. A rejected key stops the review. The ordinary review function and React hook do not read environment variables.

A server receiving the original payment sees its plaintext. For device-only input, keep the review in the browser. Never expose the project key in client props or a frontend environment variable.
