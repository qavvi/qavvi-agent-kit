# Threat model

Assets include provider session tokens, private manifest keys, request content and payment authorizations. The agent host, configured gateway and chosen provider are separate trust boundaries.

This client prevents automatic payment signing, rejects HTTP redirects and refuses non-TLS remote gateway URLs. It cannot guarantee provider honesty, response correctness, availability or refunds. A malicious agent host can access local files; run the kit with the minimum filesystem access required.

The original manifest utility signs service configurations. The protected protocol also signs requests and responses. Neither protects Solana signatures or conceals API traffic.

The gateway binds a five-minute review to the exact request and current service configuration. Shared database state permits one dispatch across gateway instances. Cancellation and expiry block pending approvals. New reviews can still authorize similar requests; this is not business-level idempotency. A malicious host can obtain unpaid reviews and assert approval, so host execution approvals remain necessary.

Paid checkout uses a fresh review with a lifetime of at most two minutes. The payer signs both the x402 transaction and a domain-separated checkout message containing the review ID, request digest, payment transaction digest, recipient, amount, network and expiry. The gateway verifies the transaction with its configured facilitator, matches the payer to the message signer, and consumes both review and payment digest before dispatch. A copied payment alone cannot authorize a different Qavvi request. This authorization is enforced by Qavvi, not by the blockchain or a provider accepting payments outside Qavvi.

A consumed approval stays locked after failure or timeout. Check the stored outcome and wallet before retrying. Native provider settlement headers are provider-reported; a completed response does not prove a correct answer or independently confirmed payout. Gateway/database availability, upstream honesty and client safety remain trust assumptions. Owner tests, treasury payments and legacy research routes use separate authorization flows.

Protected mode (`qavvi-pq-v1`) extends the optional manifest utility with persistent provider trust roots, dual-signed rotations, account-controlled terminal revocation, signed client requests, gateway dispatch authorizations and provider responses. See [protocol](docs/post-quantum-protocol.md) and [review status](docs/security-review.md). Only participating signed POST adapters are supported; other routes retain their documented authorization boundaries. A client can intentionally choose ordinary mode, but cannot downgrade an already prepared protected review. TLS, chain signatures and local host security are separate dependencies.

## Hosted Solana reviews

The [hosted reviewer](docs/solana-capsules.md#hosted-review) decrypts each transaction and its caller-supplied policy. The operator can see or retain both. The signing seed and the key store are distinct trust boundaries. Atomic deletion of the encrypted KEM secret prevents a second replica from opening another envelope for that grant. An attacker who controls the storage backend, backups and storage encryption key may recover old keys or restore consumed grants.

The wallet must compare the final message against an independently trusted policy, check the worker pin, validate account state, obtain consent and consume a wallet-issued challenge before signing. A valid review proves neither approval nor settlement. This software route cannot satisfy hardware verification. Wallet signatures and public settlement retain their normal Solana security properties.

## Sealed inference

The [sealed client](docs/sealed-client.md) uses a separate protocol for model requests. The pinned worker decrypts each request and signs a receipt over encrypted request and reply hashes. Anyone with the worker seed can sign statements and decrypt recorded traffic. A verified receipt cannot establish trusted hardware, model execution, correct output or the identity of the caller. Consult the [protocol](docs/sealed-protocol.md) for key distribution, replay prevention and metadata visibility.

## Private inference

The [offline checks and review package](docs/private-inference.md) cover local text minimization and the sealed worker boundary. The browser, its extensions and the delivered application can see the original text. Alias maps and restored replies remain sensitive. Rules can miss details or over-mask a request. Unique context, history and repeated labels can identify a person. Review the exact messages before submission, and treat model-generated aliases as untrusted input before restoring, displaying or sharing them.

On `qavvi-zdr`, the Qavvi worker, gateway and selected provider process the submitted text. Provider policy, logging, training and deletion depend on operators. A worker signature cannot establish downstream compliance. The client cannot undo a dispatch when reply verification fails.

The NEAR AI client checks reviewed GLM and Qwen deployments. Its trust depends on the SDK, hardware vendors, original measurements, allowed software and model worker. Pinning cannot detect software defects already present at first observation. Traffic metadata remains observable. This path uses classical cryptography. Live verification contacts evidence services. Offline checks alone cannot establish current hardware status.

## SOL transaction inclusion and execution

The [settlement verifier](docs/finality-settlement.md) checks bytes in a committed batch. Failed or discarded payments can still appear there. Authenticate network activation, block targets, exact signed bytes and order terms independently. A transaction ID alone cannot prove the recipient was credited.

Execution requires your own trusted validator replay or an independently pinned replay operator. A compromised operator can sign false balances. A receipt authenticates its statement, and the block vote does not authenticate execution metadata. Treat the replay key as a separate authority. Reject discarded paths, enforce expiry and atomically prevent duplicate credit. The optional worker attestation covers review only. Keep private openings and operator keys out of proof archives.

## SIMD-0772 draft block verification

The [finality verifier](docs/finality.md) treats datagrams and proof bundles as untrusted. Its caller must independently authenticate voting activation, cluster identity, each complete admitted stake and key record, and the target block. An attacker who supplies these trust inputs can construct a consistent fictional history. Ancestry also requires an authenticated replay source for every parent link. Apply rate limits to live traffic and bound concurrent collectors. Missing epochs suspend subsequent reports. Conflicting direct proofs at one slot halt the verifier.

The optional Node service assumes a trusted process and a private local directory. Keep the latest journal digest outside that directory in rollback-protected storage. A retained digest authenticates a prefix. Losing a newer digest can hide later votes or a conflict. Reopening the journal rechecks all signatures. The journal contains public votes and does not encrypt them.

Loopback access requires a separate bearer token. Anyone who obtains the token can request available proofs and learn which blocks are present. Keep it out of web clients, URLs and logs. A proof server can suppress evidence, observe requested targets or refuse service. Clients must authenticate the network, epoch records and target separately. Never use HTTP status or server diagnostics to settle a transaction.

These checks concern block finality only. They cannot independently establish activation, transaction inclusion, successful payment execution or permission to release funds.

The observer rechecks every saved vote. Its checkpoint cannot prove completeness or freshness. Keep the latest digest separately in rollback-resistant storage and retain raw captures. A sender can suppress evidence or cause resource exhaustion. Limit input rates and capture duration. A filtered recording detects conflicts only within its coverage. Preserve conflicting quorums for investigation. The Node file helpers assume a trusted local directory without hostile writers.
