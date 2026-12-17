# Verify a Qavvi inference record

Use this verifier for a `qavvi-inference-record-v1` file exported from the [Qwen3 0.6B Intel TDX worker](../deploy/inference-tdx/README.md). It checks a completed exchange without a Qavvi account, API key or new model call. [NEAR GPU receipts](gpu-receipts.md) use a different verifier. Tinfoil authenticates its own sessions and does not issue this record.

## Establish trust

Use a trusted Agent Kit checkout with dependencies installed. Get the two trust files for the deployment that served the exchange through a separately authenticated channel. Keep the files for each release and signing identity, since a guest restart rotates the signing key.

* `pin.txt` contains the SHA-256 fingerprint of the worker’s ML-DSA-65 public signing key, 64 lowercase hexadecimal characters with an optional trailing newline. Never copy it from the record. The one-time encryption key fingerprint identifies a different key.
* `measurements.json` contains the eight Intel TDX registers from [independent enrollment](../deploy/inference-tdx/enroll.mjs). Each value is 96 lowercase hex characters. Include `mrTd`, `rtMr0`, `rtMr1`, `rtMr2`, `rtMr3`, `mrConfigId`, `mrOwner` and `mrOwnerConfig`. Use the inference deployment’s values. Solana Capsule workers use separate measurements and keys.

## Run the check

From the Agent Kit root, run this command with your local paths.

```sh
node examples/verify-inference.mjs record.json --pin pin.txt --measurements measurements.json
```

The verifier checks the signed manifest and receipt locally. It checks that the Intel quote binds the recorded challenge to that exact manifest, including the model and one-time hybrid key. It then retrieves public certificates and revocation data from Intel, verifies the quote and requires an up-to-date, non-debug platform that matches every approved register. Intel can see network metadata and platform identifiers. The verifier sends no record, chat content or wallet information to Qavvi.

Success exits with code 0 and prints JSON containing the model, signing fingerprint, one-time public key fingerprint, encrypted request and response hashes, worker timestamp and collateral source. Failure exits with code 1. Treat a failed check as unverified. Keep exported evidence private unless you intend to share the hashes and deployment metadata.

## Verify offline

Add `--save-collateral intel.json` to the online command to save the validated public Intel documents to a new file. Use that file for a later offline check.

```sh
node examples/verify-inference.mjs record.json --pin pin.txt --measurements measurements.json --collateral intel.json
```

Offline verification never fetches missing documents. Intel collateral expires and the local clock must be accurate. Refresh the documents with another successful online check when needed. Historical receipts can remain verifiable after the original one-use encryption key expires.

## What a successful check proves

The independently pinned worker signed the [sealed exchange](sealed-protocol.md) hashes. The hardware quote binds the worker’s signed manifest to the approved measured environment. Intel’s hardware attestation uses classical signatures. The hybrid ML-KEM-768 and X25519 key protects the session, and ML-DSA-65 authenticates its records.

The file omits the encrypted bodies and plaintext. It cannot establish what a particular transcript said, whether an answer was accurate, or whether memory was erased. Only the original caller can establish that it generated the nonce freshly. A record cannot authorize a new request.
