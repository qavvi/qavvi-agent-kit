# Post-quantum verification for agent commerce

Qavvi's `qavvi-pq-v1` protocol adds ML-DSA-65 provider identity, request signatures and independently verifiable response receipts to participating services. Protected mode is explicit and fails closed. Ordinary marketplace discovery does not imply participation.

[Install the Agent Kit](README.md#install-the-agent-kit) before running the commands. From the checkout root, use `node bin/qavvi-pq.mjs` wherever this guide says `qavvi-pq` and `node bin/qavvi.mjs` for `qavvi`. Use absolute paths outside the checkout for private keys, trust files and request records.

## Trust and ownership

A provider generates keys locally with `qavvi-pq keygen provider.private.json`. Keep the private file outside the repository and back it up encrypted. Qavvi only receives the public key and proof of possession. Enrollment binds the key to an authenticated account that owns the registered service. This proves account control, not a legal identity, reputation, audit or honest behavior.

Confirm the provider's root fingerprint through an independent channel before using `qavvi-pq pin trust.json SERVICE_ID ROOT_FINGERPRINT`. The gateway identity endpoint is `/api/v1/protection/identity`; confirm its fingerprint independently too. Never treat a key downloaded alongside a signature as automatically trusted.

Enrollment and rotation use `qavvi-pq enroll SERVICE_ID OWNER_ACCOUNT_ID provider.private.json` and `qavvi-pq rotate SERVICE_ID OWNER_ACCOUNT_ID new.private.json old.private.json`. Both require `QAVVI_ACCESS_TOKEN`. Rotation is signed by both keys and requires the next registry version. Existing clients verify the complete chain from their pinned root and remember the highest version. A valid rotation does not establish that the old private key was uncompromised.

Revoke with `qavvi-pq revoke SERVICE_ID`. Account ownership can revoke without the lost private key. Revocation is terminal for that service identity. Recovery requires a new service identity and an explicit new trust decision. Account takeover can cause denial of service by revoking, but cannot silently rotate an already trusted key. Revocation is checked at dispatch and before accepting results. It cannot undo work already started.

## Service registration and provider integration

First publish a registered API or Agent with a public HTTPS POST endpoint, then sign its current service manifest and update the registration. Enroll its signing key. The provider must run the signed POST adapter; an ordinary API endpoint does not automatically support the protocol. Native Bazaar forwarding, built-ins, and raw MCP transport are not eligible for protected mode. A provider adapter can invoke an MCP tool internally, with that additional trust boundary documented by the provider.

See `examples/04-protected-provider/server.mjs` for document headings and word-count extraction with durable SQLite replay protection. It requires `PROVIDER_KEY_FILE`, `SERVICE_FILE`, `QUOTE_FILE`, and an independently pinned `GATEWAY_FINGERPRINT`. Retrieve and inspect the exact current service descriptor and quote from the gateway before configuring the adapter. After changing a manifest or price, re-sign the service and update the adapter configuration.

The example is a single-host integration, bound to localhost. Put it behind HTTPS and keep the SQLite database on persistent storage. Multiple provider instances must share an atomic replay store, such as a database with a unique `(service_id, request_id)` constraint. Do not use independent in-memory sets or ephemeral serverless disks. The adapter requires an injected atomic `claim` function and has no memory fallback. Keep claims through their expiry and clock-skew allowance; never reopen an uncertain request.

## Signed messages

The signing input is UTF-8 `qavvi-pq-v1:KIND\n` followed by canonical JSON. JSON object keys are sorted recursively; arrays preserve order; finite JSON numbers use ECMAScript JSON serialization. Undefined, non-finite values and non-JSON objects are rejected. Non-JavaScript implementations must match these exact bytes. SHA-256 commits to payloads, results and public-key fingerprints. This protocol does not claim that its complete system has the same security level as the ML-DSA-65 primitive alone.

Message kinds are domain-separated:

- `identity`: service ID, account owner ID, version, previous and next key fingerprints, issue time and expiry. Initial enrollment is self-signed; rotations carry old and new signatures over the identical payload.
- `request`: service ID, unique review ID, reviewed snapshot digest, input digest, endpoint, HTTP method, quote digest, payment terms digest, manifest digest, provider fingerprint, client fingerprint, issue time and expiry.
- `dispatch`: the gateway signs the request-envelope hash, service ID, expiry and whether it verified the submitted payment. This is an authorization to dispatch, not proof that settlement happened.
- `response`: the provider signs the request-envelope hash, review ID, service ID, output digest, provider fingerprint, completion timestamp and completed status.
- `gateway-receipt`: Qavvi signs the hashes of the request and provider response envelopes, plus its verification time and a statement of scope.

Signatures and public keys use canonical padded Base64 with exact ML-DSA-65 lengths. Fingerprints and hashes use lowercase hex. Unknown protocol versions and mismatched purposes are rejected. Validity lasts at most five minutes, or at most two minutes for payment reviews. The provider allows five seconds of issue-time skew. Timestamps are signer assertions, not independent trusted timestamps.

## Protected execution

Use `createProtectedClient` or `qavvi-pq prepare` and `qavvi-pq execute`. Preparation reads current registry state, verifies the root and rotation chain, checks the signed manifest and obtains a request-bound gateway review. Execution requires explicit approval and rechecks identity status. The local client key signs the exact request. A client signature identifies that key; it does not prove human understanding or consent.

The gateway verifies the request signature and current provider identity, checks wallet authorization when payment is required, atomically consumes the review, and signs the dispatch authorization. The provider independently verifies the client request, trusted gateway dispatch signature, configured destination and terms, expiry and replay state before executing. Its signed response is verified by the gateway and by the client. Invalid responses never become successful protected results. No redirects, unsigned fallback, automatic payment signing or automatic execution retries are permitted.

A 402 response consumes the initial review and returns a fresh review containing exact payment terms. Obtain wallet signatures and explicitly approve this new review. The client creates a new post-quantum request signature. The x402 payment and wallet authorization themselves still use the underlying chain's cryptography.

## Required protection in local MCP

Configure the `qavvi mcp` process with all four environment variables:

```json
{
  "QAVVI_PROTECTION": "required",
  "QAVVI_PQ_CLIENT_KEY_FILE": "/absolute/private/client.private.json",
  "QAVVI_TRUST_STORE": "/absolute/private/trust.json",
  "QAVVI_GATEWAY_FINGERPRINT": "independently-confirmed-64-character-fingerprint"
}
```

Generate the client key and pin participating providers with `qavvi-pq` first. The private key stays in the local process and is never exposed as an MCP tool argument or result. Partial or invalid configuration stops startup. In required mode, preparation and execution use the protected client exclusively, keep the existing approval step, and return the verified provider proof in `result.proof`. Unsupported services and signature failures produce errors without an ordinary-call fallback. Payment challenges remain unpaid and require the separate wallet checkout flow; the MCP process never signs payments or automatically retries.

## Receipts and privacy

`qavvi-pq execute` writes the result and proof bundle to a local file. `qavvi-pq verify-receipt result.json PROVIDER_ROOT CLIENT_FINGERPRINT GATEWAY_FINGERPRINT` verifies it offline. The verifier checks the root chain, both parties' signatures, optional gateway signature and the result digest. Supply expected request ID/input when verifying through the SDK to check a particular job.

Provider signatures and Qavvi attestations are separate envelopes. Neither proves answer correctness, refunds, service honesty or independently confirmed on-chain settlement. Offline verification proves historical signatures against the supplied keys; it cannot establish the latest revocation state or prove when an action occurred.

Public identity records contain keys and lifecycle proofs, not request or output bodies. Receipts remain private by default. Hashes can reveal low-entropy content through guessing; do not publish private receipts or claim they anonymize requests. Providers and Qavvi still receive the request data needed to perform the call. This release does not provide post-quantum transport encryption or protect unrelated wallet balances.

## Gateway operations

Apply the `provider_quantum_identities` migration before enabling protected calls. Identity records use RLS, deny public/client writes, and update through a service-role-only version-checked function. Set `QAVVI_PQ_GATEWAY_KEY` to a locally generated private key JSON in server-only secret configuration. Never put it in Vite/public environment variables. Back it up securely and publish its public fingerprint through an independently authenticated channel.

Gateway key replacement currently requires providers and clients to explicitly repin the new gateway fingerprint. It is not silently accepted as a provider rotation. Identity registry or replay-store outages fail closed. Gateway deployment, secret storage, account authentication, revocation availability, the client machine and provider runtime remain trust boundaries.
