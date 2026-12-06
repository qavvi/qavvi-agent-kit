# Threat model

Assets include provider session tokens, private manifest keys, request content and payment authorizations. The agent host, configured gateway and chosen provider are separate trust boundaries.

This client prevents automatic payment signing, rejects HTTP redirects and refuses non-TLS remote gateway URLs. It cannot guarantee provider honesty, response correctness, availability or refunds. A malicious agent host can access local files; run the kit with the minimum filesystem access required.

ML-DSA-65 signs service configurations only. It does not protect Solana signatures or conceal API traffic.

The gateway binds a five-minute review to the exact request and current service configuration. Shared database state permits one dispatch across gateway instances. Cancellation and expiry block pending approvals. New reviews can still authorize similar requests; this is not business-level idempotency. A malicious host can obtain unpaid reviews and assert approval, so host execution approvals remain necessary.

Paid checkout uses a fresh review with a lifetime of at most two minutes. The payer signs both the x402 transaction and a domain-separated checkout message containing the review ID, request digest, payment transaction digest, recipient, amount, network and expiry. The gateway verifies the transaction with its configured facilitator, matches the payer to the message signer, and consumes both review and payment digest before dispatch. A copied payment alone cannot authorize a different Qavvi request. This authorization is enforced by Qavvi, not by the blockchain or a provider accepting payments outside Qavvi.

A consumed approval stays locked after failure or timeout. Check the stored outcome and wallet before retrying. Native provider settlement headers are provider-reported; a completed response does not prove a correct answer or independently confirmed payout. Gateway/database availability, upstream honesty and client safety remain trust assumptions. Owner tests, treasury payments and legacy research routes use separate authorization flows.
