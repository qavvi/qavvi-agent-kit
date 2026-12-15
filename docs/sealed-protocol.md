# Sealed inference protocol v1

This is Qavvi’s application protocol for one encrypted request and response with a trusted worker. It uses [ML-KEM](https://csrc.nist.gov/pubs/fips/203/final) with X25519 for key establishment, [ML-DSA-65](https://csrc.nist.gov/pubs/fips/204/final) to authenticate the worker, [HKDF-SHA-256](https://www.rfc-editor.org/rfc/rfc5869) for key derivation and AES-256-GCM for authenticated encryption. The wire format is specific to Qavvi. These standards do not certify this implementation.

## Trust boundary

- A client must already trust the SHA-256 fingerprint of the worker’s raw ML-DSA public key. Supply the pin from a reviewed release or a separate authenticated channel. A pin copied from the presented manifest or receipt cannot establish trust. A key change requires independent verification before updating the pin.
- The **qavvi-gateway** worker sees the decrypted request. It forwards accepted messages to Vercel AI Gateway and the model provider, who can read and may retain them. Redact sensitive data locally first. **self-hosted** denotes a worker run by its operator, who controls the worker and any connected runtime.
- **qavvi-zdr** also terminates encryption at the worker. The worker requests a fixed provider and a zero data retention policy. See the [private inference review](private-inference.md) for scope and tests.
- A signed mode and model are assertions made by the worker. The signature cannot establish the underlying hardware, executing software, model identity, the provider’s policies, or whether the answer is true. The protocol does not supply hardware attestation. It does not authenticate a user or authorize a payment.
- TLS remains necessary outside local development. Network metadata, the selected model, message sizes and timing remain visible. A compromised client, worker or key can defeat the protection. The worker derives long-lived keys from a single master seed. Compromise of that seed can expose recorded ciphertexts, even for expired manifests. Rotate and protect it accordingly.

## Message flow

1. GET `/api/sealed/v1/manifest?model=<model-id>`. Check the signed manifest against the independently pinned worker fingerprint, exact requested mode and model, and current time. Its lifetime is five minutes.
2. Seal the request locally and POST `{manifest, request}` to `/api/sealed/v1/completions`. The encrypted payload carries `messages` and optional `max_tokens`. The client retains an opaque one-use session. Never send or persist that session.
3. The worker checks the manifest, allowed mode and model, timestamps and authenticated ciphertext. Before giving the payload to the application it must claim the random 32-byte request ID atomically across all worker instances. A duplicate claim, expired request or storage failure stops the call. Retain claims at least through expiry with a clock-skew margin. Requests are valid for up to 90 seconds, bounded by manifest expiration.
4. The worker encrypts one reply and signs a receipt over ciphertext hashes and metadata. The client checks the signature and all bindings before decrypting. For an accepted request the response deadline is two minutes past request expiry. A local clock may trail by up to 15 seconds for issuance checks. A failed exchange cannot silently retry or switch to a plaintext route.
5. Retain `{manifest, receipt}` for offline verification. These records omit both plaintext and ciphertext bodies. They disclose the route, ID, keys, times and hashes. Verification authenticates the worker’s claim about the two ciphertext hashes. Matching them to actual encrypted messages requires those messages. The request expiry governs execution, so archived evidence remains verifiable after expiry. An offline verifier cannot detect key revocation without an independently maintained pin policy.

## Encoding and derivation

The reference is [shared/sealed.js](../shared/sealed.js), using `@noble/post-quantum@0.7.1` presets `ml_kem768_x25519` and `ml_dsa65`. Binary values use canonical padded standard Base64. IDs and SHA-256 hashes use lowercase hexadecimal. Times are integer Unix milliseconds. Each signed, authenticated or hashed object is flat with fixed field names and only strings or safe integers. Inputs to signatures, AAD and hashes are UTF-8 bytes of `qavvi-sealed-v1/<label>`, a line feed, and compact JSON with lexicographically sorted keys. Reject unknown fields and ambiguous encodings.

The worker derives separate 32-byte ML-DSA and hybrid KEM seeds using HKDF with a random 32-byte master seed, the UTF-8 salt `qavvi-sealed-v1` and the respective info strings `qavvi-sealed-v1/worker-signing` and `qavvi-sealed-v1/worker-kem`. The worker signs a manifest containing version, mode, model, issue and expiration times, fingerprint, signing key and KEM key. Signature labels are `manifest-signature` and `receipt-signature`, excluding only the signature field.

The request header includes a fresh encapsulation, ID, 12-byte random IV, version, mode, model, issue and expiration times, and the hash of the signed manifest. Its canonical `key-context` SHA-256 digest is the salt for HKDF over the hybrid shared secret. Separate keys use info `qavvi-sealed-v1/request` and `qavvi-sealed-v1/response`. The response header contains version, ID, the request hash and a new 12-byte random IV. Each direction uses its header as AAD with the respective label `request-aad` or `response-aad`. AES-GCM uses a 128-bit tag appended to ciphertext. Digest labels `manifest`, `request` and `response` cover the signed manifest, complete request, and complete encrypted reply excluding its receipt.

Run `node --test tests/sealed.test.mjs` to exercise the protocol, including byte changes, substitution, concurrent duplicate claims and expiry.
