# Sealed inference protocol v1

This is Qavvi’s application protocol for one encrypted request and response with a trusted worker. It uses [ML-KEM](https://csrc.nist.gov/pubs/fips/203/final) with X25519 for key establishment, [ML-DSA-65](https://csrc.nist.gov/pubs/fips/204/final) to authenticate the worker, [HKDF-SHA-256](https://www.rfc-editor.org/rfc/rfc5869) for key derivation and AES-256-GCM for authenticated encryption. The wire format is specific to Qavvi. These standards do not certify this implementation.

## Trust boundary

- A client must already trust the SHA-256 fingerprint of the worker’s raw ML-DSA public key. Supply the pin from a reviewed release or a separate authenticated channel. A pin copied from the presented manifest or receipt cannot establish trust. A key change requires independent verification before updating the pin.
- The **qavvi-gateway** worker sees the decrypted request. It forwards accepted messages to Vercel AI Gateway and the model provider, who can read and may retain them. Redact sensitive data locally first. **self-hosted** denotes a worker run by its operator, who controls the worker and any connected runtime.
- **qavvi-zdr** also terminates encryption at the worker. The worker requests a fixed provider and a zero data retention policy. See the [private inference review](private-inference.md) for scope and tests.
- **private-worker** uses [a paired worker](private-worker.md) on a trusted model machine. The browser encrypts the current message to that worker, which forwards plaintext to a local llama.cpp process. Both the worker and local model can read the message. The user trusts the browser code supplied by the website. This mode is separate from hosted confidential GPU inference.
- A signed mode and model are assertions made by the worker. The signature cannot establish the underlying hardware, executing software, model identity, the provider’s policies, or whether the answer is true. The protocol does not supply hardware attestation. The browser pairing check establishes possession of a shared secret. It does not identify a person or authorize a payment.
- Use TLS for hosted routes. Keep the private worker and llama.cpp on loopback. Any connection between machines also needs an authenticated private tunnel. Network metadata, the selected model, message sizes and timing remain visible. A compromised client, worker or key can defeat the protection. The gateway and persistent `self-hosted` example derive long-lived keys from a single master seed. Compromise of that seed can expose recorded ciphertexts, even for expired manifests. Rotate and protect it accordingly.

## Message flow

1. GET `/api/sealed/v1/manifest?model=<model-id>`. Check the signed manifest against the independently pinned worker fingerprint, exact requested mode and model, and current time. Its lifetime is five minutes.
2. Seal the request locally and POST `{manifest, request}` to `/api/sealed/v1/completions`. The encrypted payload carries `messages` and optional `max_tokens`. The client retains an opaque one-use session. Never send or persist that session.
3. The worker checks the manifest, allowed mode and model, timestamps and authenticated ciphertext. Before giving the payload to the application it must claim the random 32-byte request ID atomically across all worker instances. A duplicate claim, expired request or storage failure stops the call. Retain claims at least through expiry with a clock-skew margin. Requests are valid for up to 90 seconds, bounded by manifest expiration.
4. The worker encrypts one reply and signs a receipt over ciphertext hashes and metadata. The client checks the signature and all bindings before decrypting. For an accepted request the response deadline is two minutes past request expiry. A local clock may trail by up to 15 seconds for issuance checks. A failed exchange cannot silently retry or switch to a plaintext route.
5. Retain `{manifest, receipt}` for offline verification. These records omit both plaintext and ciphertext bodies. They disclose the route, ID, keys, times and hashes. Verification authenticates the worker’s claim about the two ciphertext hashes. Matching them to actual encrypted messages requires those messages. The request expiry governs execution, so archived evidence remains verifiable after expiry. An offline verifier cannot detect key revocation without an independently maintained pin policy.

## Private worker pairing

The [browser worker](../examples/self-hosted/worker.mjs) binds to `127.0.0.1:8789`. The [CLI](../cli/private-worker.mjs) creates an owner-only pairing file containing the public signing fingerprint, a 32-byte random secret and the model alias. Each startup creates a fresh signing identity and secret. The worker checks the loopback peer, Host header and expected Qavvi origin. A successful browser preflight only permits the browser to attempt the request.

For each GET or POST, the client generates a fresh 32-byte nonce. It sends `Authorization: Qavvi <nonce>.<tag>` with both values encoded as lowercase hexadecimal. The tag is HMAC-SHA-256 under the pairing secret over the UTF-8 bytes of `qavvi-pair-v1`, the nonce hex, the uppercase method and the exact request path with query. Each field ends in one LF byte. The original request body bytes follow, empty for GET. The secret itself stays off the wire. The worker remembers authenticated nonces until shutdown and stops accepting requests after 8,192 nonces. Pair again after restarting.

The worker signs a fresh hybrid KEM public key for each five-minute manifest. A worker can hold at most 64 outstanding grants. Only the issuing process holds the corresponding random private key. The signed mode must be `private-worker`. Persistent workers cannot issue or open grants in that mode. Verification of the signature confirms the worker’s statement about its key, without proving how the operator handled the secret material.

Only one envelope can be opened under a grant at a time. A ciphertext that fails authentication leaves the grant available. The first successful request ID claim retires its grant before model dispatch, even if inference subsequently fails. A second envelope with a different request ID cannot use the same grant. The reference uses in-memory SQLite claims scoped to this process. On restart, previously issued grants cannot be opened. Use a new pairing file and verify the new signing fingerprint.

The worker attempts to clear private key buffers after a claim, on expiry or at shutdown. JavaScript cannot guarantee erasure of every copy. Possession of the signing seed alone cannot regenerate a discarded random KEM key. Compromise of a running endpoint can still expose messages.

## Hosted Solana reviews

The separate [hosted transaction profile](solana-capsules.md#hosted-review) uses the mode `private-worker` with the fixed model `qavvi/solana-hosted-v1`. It performs deterministic checks without running a language model. It derives a separate signing identity and uses a shared one-use encrypted key store. Two replicas may serve the same exchange. A failed decryption consumes the grant, and the worker operator can read the transaction and limits. Local paired worker slots continue to stay in memory on one machine.

## Encoding and derivation

The reference is [shared/sealed.js](../shared/sealed.js), using `@noble/post-quantum@0.7.1` presets `ml_kem768_x25519` and `ml_dsa65`. Binary values use canonical padded standard Base64. IDs and SHA-256 hashes use lowercase hexadecimal. Times are integer Unix milliseconds. Each signed, authenticated or hashed object is flat with fixed field names and only strings or safe integers. Inputs to signatures, AAD and hashes are UTF-8 bytes of `qavvi-sealed-v1/<label>`, a line feed, and compact JSON with lexicographically sorted keys. Reject unknown fields and ambiguous encodings.

For persistent workers, the implementation derives separate 32-byte ML-DSA and hybrid KEM seeds using HKDF with a random 32-byte master seed, the UTF-8 salt `qavvi-sealed-v1` and the respective info strings `qavvi-sealed-v1/worker-signing` and `qavvi-sealed-v1/worker-kem`. A private worker derives only the signing seed this way and independently generates each hybrid KEM key pair. The worker signs a manifest containing version, mode, model, issue and expiration times, fingerprint, signing key and KEM key. Signature labels are `manifest-signature` and `receipt-signature`, excluding only the signature field.

The request header includes a fresh encapsulation, ID, 12-byte random IV, version, mode, model, issue and expiration times, and the hash of the signed manifest. Its canonical `key-context` SHA-256 digest is the salt for HKDF over the hybrid shared secret. Separate keys use info `qavvi-sealed-v1/request` and `qavvi-sealed-v1/response`. The response header contains version, ID, the request hash and a new 12-byte random IV. Each direction uses its header as AAD with the respective label `request-aad` or `response-aad`. AES-GCM uses a 128-bit tag appended to ciphertext. Digest labels `manifest`, `request` and `response` cover the signed manifest, complete request, and complete encrypted reply excluding its receipt.

Run `node --test tests/sealed.test.mjs tests/one-time-worker.test.mjs` to exercise the protocol, including byte changes, substitution, concurrent duplicate claims and expiry.

## Managed worker interoperability tests

The [Chutes transport codec](../src/chutes-transport.mjs) exercises a separate ML-KEM wire format with a local test peer. It has no network access or provider credentials. A hosted integration would need an independent check binding the encryption key to fresh, trusted hardware evidence before sending a request. The codec is separate from the confidential GPU relay and the paired worker.
