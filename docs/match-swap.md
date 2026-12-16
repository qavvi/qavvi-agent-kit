# Match a private Capsule to a signed swap

Use this when your app has a signed Vector swap and you need to check that its Raydium instruction matches the one the confidential worker reviewed. The command runs from a trusted Agent Kit checkout with Node 24.22.1 or later on macOS or Linux. It has no wallet or broadcast step.

## Recheck the published transaction

```sh
npm ci --ignore-scripts
npm run capsules:match -- --recheck-published --settlement
```

The command verifies the [published devnet transaction](pq-swaps.md) and sends its reconstructed inner swap for a **new** encrypted hardware review. It accepts only the bundled example with the pinned transaction signature. It checks the reply against a fresh challenge, then checks finalized transaction bytes, token movements and fees at slot 533717113.

Compare `workerFingerprint` with the [release record](tdx/README.md) and `mrTd` and `rtMr3` with the [pinned measurements](tdx/qavvi-tdx-measurements-eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3.json). The fingerprint identifies the worker key. The measurement values come from the authenticated Intel TDX quote for the remote worker. Verification checks MRTD, all four runtime registers and the other pinned fields. The hardware being checked is the server processing the review.

The result says `new-retrospective-review`. It proves that the current worker reviewed the same inner instruction. The original private review is absent from the public transaction. This check cannot establish when the original operator reviewed it.

## Check your app's saved evidence

During the [authorization flow](../examples/solana/authorize-swap.mjs), keep three items separately. Save them outside the checkout. Treat a signed transaction as sensitive until it has finalized or expired.

| File | Source |
| --- | --- |
| `swap.json` | Exactly `{proof, signedTransaction}`. Use the returned proof object and standard padded base64 for the signed transaction bytes. |
| `review.private.json` | The output of `createSolanaReview`, preferably encrypted with `encryptSolanaReview`. Keep the private opening. A public receipt or a Moss price watch preview cannot substitute for this file. |
| `record.private.json` | Exactly `{challenge, reviewId, signature}` from a trusted app record. Keep the challenge your app issued, the review ID from the approval prompt and the final transaction signature from your wallet flow. |

Preserve the challenge and approval ID in a separate trusted store as the flow happens. Associate the wallet's transaction signature with that record after signing. A record built from the files under inspection loses the independent check. The three files alone do not prove the order of events.

Use owner-only permissions (0600 or 0400) on the review, record and passphrase file. For an encrypted archive run

```sh
node cli/match-swap.mjs /private/swap.json /private/review.private.json \
  /private/record.private.json --passphrase-file /private/passphrase --settlement
```

Omit `--passphrase-file` and its path for a plain private review. Keep the passphrase itself out of shell arguments. The saved-file command checks the worker key and measurements pinned in the checkout. It accepts only the wallet TDX profile. It verifies the signed review, its opening, the separate record, exact policy, inner message, ML-DSA-44 authorization and Ed25519 fee signature. A failed check exits nonzero. The output omits addresses, amounts, transaction ID, challenge and private opening.

## Network and proof boundaries

Both modes fetch Intel verification data. Only the published recheck requests a new Capsule from the Qavvi worker. Saved review files stay on your device. Add `--settlement` as the last argument to look up the public signature on Solana devnet after the evidence matches. Without it, `settlementChecked` remains false. An RPC outage or missing history can prevent settlement verification.

The worker reviews the inner Raydium swap. The client verifies the outer Vector transaction and the fee signature separately. The signature on the swap does not commit to a Capsule ID. Even a successful match cannot prove that a review preceded signing. Historical receipts never authorize another transaction. Settlement is public.

Run `node --test tests/live/match-swap.mjs` to repeat the encrypted archive round trip with a separate verifier process and an intentionally mismatched app record.
