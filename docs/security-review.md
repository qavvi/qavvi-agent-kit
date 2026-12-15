# Security evidence and independent review

## Review status

This release has automated tests and implementation review by its authors. No external security audit has been completed, and no independent reviewer has endorsed this protocol. Using a NIST-standardized primitive does not make Qavvi NIST-certified or certify this integration.

## Reproduce the evidence

For local masking, sealed model requests and the separate confidential GPU client, see the [private inference review package](private-inference.md). The checks below cover protected tool calls.

Run `npm ci --ignore-scripts`, `npm run check`, and `npm test` from the agent-kit repository. `tests/protection.test.mjs` covers signature tampering, purpose confusion, malformed encodings, trusted root substitution, dual-signed rotation, rollback, persisted revocation, concurrent replay, expired requests, unsigned gateway dispatches, provider failures and receipt alteration. The website repository adds HTTP gateway tests for review downgrade, changed input, pending-call revocation and invalid provider responses, alongside existing checkout tests.

The provider example uses real ML-DSA signatures and persistent replay storage. Its example business result is document structure extraction. It does not simulate quantum attacks or demonstrate that x402 settlement is quantum-resistant. Paid integration tests use facilitator fixtures; a funded production settlement requires a separately authorized wallet test.

`tests/provider-persistence.test.mjs` restarts the example provider process and confirms that replay claims survive. MCP tests cover incomplete protection configuration, explicit approval and refusal to fall back after a signature failure. Run `node scripts/benchmark-protection.mjs` from a source checkout for primitive timings. The captured [benchmark](benchmark.json) measures local signing and verification only, not network latency, provider execution or production throughput.

## External review package

Scope: `src/protection.mjs`, `src/trust-store.mjs`, `src/protected-client.mjs`, `bin/qavvi-pq.mjs`, provider adapter, gateway protection/dispatch integration, registry migration and deployment configuration. Pin the exact Git commits and dependency lockfiles for the engagement. The gateway owner must provide its private source to the selected reviewer under an agreed scope.

A qualified reviewer should examine:

1. Canonical serialization, domain separation, hash commitments, ML-DSA usage and dependency provenance.
2. Initial identity binding, independent trust bootstrap, key storage, rotation, account-only revocation, disaster recovery and rollback attacks.
3. Approval binding, downgrade resistance, input/price/recipient substitution, clock handling and confused-deputy attacks.
4. Cross-process replay handling, races with revocation, retries after uncertain outcomes, payment verification and settlement boundaries.
5. Receipt attribution, privacy, secret handling, SSRF protections and resource-exhaustion limits.
6. Database grants, RLS, RPC ownership checks and deployment secret configuration.

Review completion requires a dated external report naming its scope and commits, a findings register, fixes, and retests. Publish the report or a reviewer-approved summary only after that work is actually performed. Do not describe a prepared review package as an audit.
