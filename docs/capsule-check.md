# Check a Solana Capsule against a transaction

For a Moss review, use the [worker fingerprint and measurements](tdx/README.md) for the release that issued it. Verify your trust source independently of the review file.

Use [Capsule Check](https://qavvi.xyz/capsule-check) or the SDK to answer two questions. Did the trusted worker sign this review? Did the final transaction keep every byte of the reviewed message?

## Choose which file to keep

| File | Contains | What you can check |
| --- | --- | --- |
| Public Capsule JSON | Signed evidence, salted commitment and optional hardware evidence | Worker signature and review time. It omits the transaction. |
| Private review JSON | Public Capsule, original message, policy, wallet challenge and private opening | The exact transfer or swap, including accounts, amounts and blockhash. |
| Encrypted review JSON | Encrypted private review, version, random salt and IV | Same comparison after unlocking with a passphrase and independent trust settings. |

Keep private reviews confidential. Base64 is reversible. Anyone with the unencrypted file can read the transaction. Keep it out of public logs, analytics, issue reports, URLs and public storage. A signed transaction can be submitted by anyone holding the bytes while it is valid. Save it only if you need it, with appropriate access controls. No file requires a wallet secret.

Get the expected worker fingerprint independently from your operator. Trusting a key because it arrived in the same file allows an unrelated worker to sign its own version of events.

## Create the private file

Use the standalone package below. The Agent Kit equivalents are `qavvi-agent-kit/solana` and `qavvi-agent-kit/solana/review`.

```js
import { reviewSolanaTransaction } from "@qavvi/capsules"
import { createSolanaReview, verifySolanaReview } from "@qavvi/capsules/review"

const context = { message, policy, workerPin, challenge }
const disclosure = await reviewSolanaTransaction({ ...context, transport })
const review = await createSolanaReview({ ...context, ...disclosure })
const privateJson = JSON.stringify(review)
```

The SDK verifies the original disclosure before export. Save only `JSON.stringify(disclosure.capsule)` if you want to share public evidence. Use separate storage for each private review. Do not log the return value.

## Compare at handoff or during an investigation

```js
const result = await verifySolanaReview({
  review: JSON.parse(privateJson),
  workerPin: trustedFingerprint,
  candidate: finalBytes,
  format: "transaction"
})
if (!result.matches) {
  // Display changes privately and start a new review.
  showDifferences(result.changes)
}
```

Use `format: "message"` for raw unsigned message bytes. A complete `"transaction"` needs one signature slot, either empty or containing a valid Ed25519 signature by the candidate fee payer. A different sender may sign a different transaction. A valid signature alone does not establish a match.

The SDK throws for invalid evidence, a bad signature or malformed transaction framing. When the bytes differ it returns `matches: false`. Changed fields are diagnostics. An unfamiliar layout can produce only a generic mismatch. Inspect the external candidate independently. For SPL transfers the destination is a token account. The checker cannot infer its wallet owner offline.

This is a historical comparison, even for an expired review. The policy in the file describes what the worker reviewed. It must never replace the wallet’s own policy. The checker has no RPC, consent or replay check and cannot prove chain settlement. Use [the wallet adapter](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md) with an independently issued challenge, trusted policy, fresh account checks and explicit approval for signing.

## Encrypt a review

In Capsule Check, choose **Save an encrypted copy** after loading your review and entering your trusted worker fingerprint. Choose a long random passphrase and keep it in your password manager. To check a saved file, select it, supply the fingerprint and passphrase, then compare the final bytes. The offline page supports software reviews. Hardware reviews require the Node verifier with independently trusted measurements.

```js
import { encryptSolanaReview, decryptSolanaReview } from "@qavvi/capsules/archive"

// Provide these from the app, never from the archive.
const trust = { workerPin, verifyHardware } // omit verifyHardware for software
const archive = await encryptSolanaReview({ review, passphrase, ...trust })
const encryptedJson = JSON.stringify(archive)
const unlocked = await decryptSolanaReview({
  archive: JSON.parse(encryptedJson), passphrase, ...trust
})
const result = await verifySolanaReview({ review: unlocked, candidate, ...trust })
```

Both operations authenticate the signed review. A correct password alone cannot establish trust in a worker. The archive never grants signing authority. For Node, create an owner-only UTF-8 passphrase file with your secrets manager. Use one line and mode 0600 or 0400 on POSIX. Never put a secret in a command argument. Add `--tdx trusted-measurements.json` to both commands for a hardware review.

```sh
npx --no-install qavvi-verify-capsule private.json --pin "$TRUSTED_WORKER_PIN" --encrypt-to locked.json --passphrase-file "$SECRET_FILE"
npx --no-install qavvi-verify-capsule locked.json --pin "$TRUSTED_WORKER_PIN" --passphrase-file "$SECRET_FILE" --message message.bin
```

Encryption leaves the original intact. The CLI writes an owner-only new file and refuses overwrites. When comparing an archive, decrypted data stays in process memory. Anyone who gets the file can attempt offline password guesses. Use at least 12 characters and keep the password separate. A lost password cannot be reset. File size and filename remain visible.

The v1 format uses AES-256-GCM with a 12-byte random IV, a 128-bit tag and the version string as additional authenticated data. The key comes from PBKDF2-HMAC-SHA256 with 600,000 iterations, a fresh 16-byte salt and the exact UTF-8 passphrase. It accepts up to 64 KiB of review JSON. Encryption at rest is separate from worker transport, hardware evidence and on-chain settlement.

## Check in a browser or the terminal

Open [the standalone checker](https://qavvi.xyz/capsule-check) and choose **Try a sample swap**. Switch from a changed minimum to the original message. The built-in example uses a new local worker each time. To check your own file choose **Use my own file**, provide an independent fingerprint and, for a private review, paste standard padded Base64 or choose a raw binary file. Use **Save offline** to download the whole HTML page. It includes its fonts and verification code. Compare the downloaded file with the [published SHA-256 checksum](https://qavvi.xyz/capsule-check.sha256) from a trusted release. A checksum from the same host checks download integrity only.

```sh
npx --no-install qavvi-verify-capsule proof.json --pin "$TRUSTED_WORKER_PIN"
npx --no-install qavvi-verify-capsule private.json --pin "$TRUSTED_WORKER_PIN" --message message.bin
npx --no-install qavvi-verify-capsule private.json --pin "$TRUSTED_WORKER_PIN" --transaction transaction.bin
```

In the Agent Kit checkout replace `npx --no-install qavvi-verify-capsule` with `npm run capsules:verify --`. The CLI accepts binary candidate files. The signature field describes the final candidate. If the sender changes, a valid candidate signature can belong to a different account. Always require a matching review. It reports changed field names without their values, exits with status 1 on a mismatch or invalid input, and reports expiry separately.

**Hardware reviews require Node.** Append `--tdx trusted-release.json` to the CLI or provide your own `verifyHardware` from [the TDX guide](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-tdx.md) at review, export and comparison. Current Intel collateral requires a network connection. The offline browser refuses a hardware review instead of silently skipping the verification.
