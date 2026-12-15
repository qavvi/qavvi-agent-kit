# Verify a team or comparison proof

A team proof records a signed sequence of one to three confidential GPU receipts. It can show that the file you received contains the same sequence someone sealed, including the exact exported worker evidence.

## Keep the fingerprint separate

When sealing a run, save the 64-character signing key fingerprint somewhere you trust, separate from the downloaded `qavvi-team-proof.json` file. Each seal creates a new signing key. To check someone else's file, ask that person for the fingerprint over a separate authenticated channel. Anyone able to replace both the file and the fingerprint can create a replacement proof.

## Run the offline check

Use a trusted checkout with Node.js 24.22.1 or later. Install dependencies with `npm ci --ignore-scripts` before going offline. Replace `HEX` with the trusted fingerprint.

```sh
node cli/verify-team-proof.mjs --fingerprint HEX qavvi-team-proof.json
```

This command works offline by default. It requires the fingerprint, checks the ML-DSA-65 seal and verifies each Ed25519 signature against the key supplied in its GPU receipt. It prints the included step count, roles and model IDs. Confirm the list matches what you expected. A team proof with one or two steps covers a partial team run.

The offline check does not prove the supplied worker keys belong to approved hardware. To verify hardware too, opt in to network access.

```sh
node cli/verify-team-proof.mjs --hardware --fingerprint HEX qavvi-team-proof.json
```

Only after every offline check passes does this command recheck each worker's archived evidence against the kit's deployment pins. The [hardware check](gpu-receipts.md) contacts evidence services. It runs no inference. It cannot establish that a worker is online now.

## Verify a comparison

In [Compare](https://qavvi.xyz/compare), select **Create signed proof** after both answers arrive. Download the file and save the signing key fingerprint separately. Use the [browser verifier](https://qavvi.xyz/team?proof=comparison#verify) or run this command with the trusted fingerprint in place of `HEX`.

```sh
node cli/verify-team-proof.mjs --comparison --fingerprint HEX qavvi-comparison-proof.json
```

Add `--hardware` to check the archived worker evidence online. Use `--comparison` when you expect a complete pair. It rejects partial or full team runs. Without this option, the verifier recognizes both types and reports which it checked.

A comparison uses the same signed format and exactly two ordered roles, `First model` and `Second model`. Both model IDs must be different and supported by the verifier. Both request hashes and both response hashes must be distinct. Check the model order against the original selection. The signer groups the two receipts. The workers do not confirm that the requests were related, ran together or contained the same question.

## What a successful check means

- The fingerprint is the SHA-256 digest of the raw ML-DSA-65 public key. Matching it ties the file to that key. The proof by itself does not establish a person, device, account or creation time.
- The seal signs the UTF-8 encoding of compact JSON `["qavvi.team-proof.v1", rows]`. Each row is `[role, model, receiptDigest]`. The digest is lowercase SHA-256 hex over the UTF-8 bytes of the compact receipt JSON in exported property order. Do not reorder receipt fields.
- Each worker signature covers its model ID and the hashes of one encrypted exchange. The verifier rejects repeated request or response hashes, unrecognized role sequences and mismatched models. The team seal covers order and role labels. Workers do not certify the labels or how one step used the previous answer.
- The proof does not authenticate any plaintext, answer quality, handoff, user approval or private source material. The ML-DSA-65 seal does not change the worker signature scheme or the encryption used for inference.
- A proof exposes metadata including model IDs, roles, hashes and public hardware reports. Treat it accordingly.

The verifier accepts a regular file up to 10,520,000 bytes. Exit code 0 means all requested checks passed. Code 1 means the file or verification failed. Code 2 means the arguments are invalid.
