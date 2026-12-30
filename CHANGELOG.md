# Changelog

## 0.38.0

- [Compare two saved mainnet SOL records](examples/solana/public-payment/README.md#pin-both-records-before-comparing) against the original order and invoice slot range. The optional CLI replay checks the agreed transaction in LiteSVM. Local replay cannot prove network finality.
- [Check two SOL observations in Agent Kit](docs/mcp-tools-reference.md#compare-two-reports-of-a-sol-transfer). Apply trusted file hashes and limits on fees, reported slots and compute units before accepting an agent report.
- [Pin Launch Guard evidence](docs/launch-guard.md) for the lock and balance reports. Agents can require the reported block time to match across observations.
- [Check Vector settlement](docs/vector-settlement.md) against a trusted slot range. Reject incomplete execution and swap records, and check simulation sample counts before contacting Edgenet.

- Test signed Solana v2 transactions across Capsules, Solana Kit and web3.js with [Wallet Compatibility Lab](tests/interop/wallet-lab/README.md) and the new `@qavvi/capsules/wallet-lab` entry point. The app supplies the preview libraries.
- Match the sender, fee payer, recipient and lamports independently in signed SOL transfers. Check fee ceilings during balance replay.
- Reproduce the [published reader checks](tests/interop/wallet-lab/solpq-result.json) on SolPQ data. The separate [Go replay](tests/interop/solana-go/README.md) covers the same 38 files as the JavaScript matrix.
- Measure [14 metered channel layouts](tests/interop/payment-channels/README.md) and [replay a late vote across three verifiers](tests/interop/simd0772/README.md). The synthetic key rotation case produces different stake totals. These checkout tests do not establish execution or consensus.
- [Recover a dropped receipt](examples/pqpay/README.md#recover-a-dropped-receipt-offline) in a fresh process using an archived transaction, PQ402 SDK 0.11.0 and mock transport. Adapted from [PQ402 Core's proposal](https://github.com/qavvi/qavvi-agent-kit/pull/6).
- [Verify a simulation file offline in JavaScript](docs/quantum.md#verify-the-original-file-offline-in-javascript) with `verifyQuantumSimulationInput`. Check the original binary or JSON digest and the signed message ID before deciding whether to simulate.
- [Check a signed Edgenet transaction before simulation](docs/quantum.md) with `--expect-id`, `--transaction-sha256` and `--require-evidence-pins`. A mismatch stops the CLI before it contacts an RPC. SDK callers can supply `expectedTransactionId`.
- [Check readiness budgets before sending data to the network](docs/readiness.md) and run the [Solana Readiness Action](https://github.com/qavvi/solana-readiness-action/tree/6df0eb8017ae2663b79bb60874e9011e74b9acde) in CI.
- [Verify public payment evidence](examples/solana/public-payment/README.md) against the expected order. [Launch Guard](docs/launch-guard.md) also supports checking saved review evidence before replay.

## 0.37.0

- [Verify an archived mainnet SOL transfer and its hardware audit offline](examples/solana/public-payment/README.md#verify-the-hardware-audit-offline) with `qavvi-public-payment bundle` and `verify-bundle`. The SDK exposes the same flow through `createPublicPaymentBundle` and `verifyPublicPaymentBundle`.
- Require an external transaction signature and SHA-256 digest of the exact bundle. Check the Ed25519 payment signature, ML-DSA-65 audit and Intel TDX evidence. An optional second record must agree on the transaction, balances and block position.
- Fail closed when the Intel verification data expires. The audit covers an already completed payment. Finality relies on archived RPC data. This check cannot authorize signing or credit.

## 0.36.0

- [Replay a public Edgenet transaction with two ML-DSA-44 signers](docs/typed-signers.md#check-a-public-edgenet-sample) offline. The optional live test checks exact transaction digests for each reviewed cluster. Signing and settlement keep their original network pins.
- [Capture, replay and compare completed SOL payments](examples/solana/public-payment/README.md) using the SDK or `qavvi-public-payment`. The SDK can also import original RPC result bytes. Two bundled mainnet records let you compare the wallet signature, balances, fee and position in the reported block offline. Finality still relies on RPC.
- [Check project authority or a signed 90/10 allocation](docs/project-history.md) against a pinned account snapshot using the CLI or GitHub Action. The result applies to the archived slot. It cannot establish a payout.
- Reject conflicting transaction IDs in settlement checks and public audits. Integrations that supply transaction IDs should use the signed transaction's first signature.
- [Launch Guard](docs/launch-guard.md) adds `reportedBlockTimeStatus` to snapshot reports. A missing block time returns `unavailable`. A conflicting time fails the check.
- The Agent Kit repository adds [JavaScript and Rust vote delivery tests](tests/fixtures/simd0772/peer/README.md) for 162 delivery orders and a one-vote buffer. Its MCP server reports the installed package version.

## 0.35.0

- [Plan a staged migration](docs/readiness.md#plan-a-signer-migration-in-stages) with `--signer-plan`. Use `--require-ml-payer` to check the current fee payer independently of the projection.
- [Verify a signed validator key removal](docs/vote-registration.md) and its refund recipient with `verifyVoteUnregistrationTransaction`. The offline check cannot establish current withdrawal authority, execution or a refund.
- Read [saved Solana records](docs/readiness.md#read-a-saved-result-without-losing-precision) with `parseReadinessRecord`. Payment audits, simulations, benchmarks and Vector checks reject ambiguous inputs that older versions could accept. Preserve original JSON bytes and use exact integers for slots, amounts and instruction positions.
- In the full Agent Kit, [compare eight simulated peer vote cases](tests/fixtures/simd0772/peer/README.md) across JavaScript and Rust and [check a Launch Guard lock](docs/launch-guard.md#check-a-pinned-lock-with-an-agent) through MCP with operator-approved evidence. The peer comparison and MCP server require the repository checkout. Neither proves mainnet finality.

## 0.34.0

- [Import a signed project history and checkpoint](docs/project-history.md#import-history-and-checkpoint-files) from bounded UTF-8 files with `parseProjectHistory` and `parseProjectCheckpoint`. Call `verifyProjectHistory` to check the signatures and record order.
- Prepare a creator and fee split comparison before reading from RPC. The comparison stays tied to the project you approved. The example RPC readers reject ambiguous JSON.
- See which checkpoint fields conflict and how much network fee the treasury approved. Shared sponsored launches report starting and ending balance differences separately from signed records.
- If you validate exact report schemas, account for `conflictFields` on diverged histories, `feeLamports` on treasury approvals and optional `launchClaims.sponsoredBalances`. Strict CI decisions are unchanged.

## 0.33.0

- [Verify a completed SOL transfer](examples/solana/public-payment/README.md) with `qavvi-public-payment`. Check the wallet signature, amount, fee and block position against Solana RPC, then verify the hardware audit made after settlement. The package includes the public transaction and signed audit. Finality still relies on RPC.
- [Compare signed project histories](docs/project-history.md) against a saved checkpoint. Identify conflicting records and key rotations. Keep unsigned launch observations separate from signed claims and bind them to the input captured before RPC reads.
- [Rehearse a token lock check](docs/launch-guard.md) with Launch Guard. The Solana program is a local prototype.
- [Check SIMD-0772 vote registrations and peer votes](docs/simd-0772.md) with offline demos. These tools do not establish mainnet consensus finality.

## 0.32.0

- [Measure post-quantum transactions](docs/quantum.md) with `qavvi-quantum` or `@qavvi/capsules/quantum`. Estimate a CU limit, compare instruction costs and fail CI when the median, p95 or budget exceeds your policy.
- [Check Vector authorizations](docs/vector.md) against trusted prior keys and nonces. Trace key rotations, check signed swap terms and [reconcile the swap output and payer debit](docs/vector-settlement.md) against Solana RPC records.
- Verify native ML-DSA-44 signatures locally. Explicitly opt in to read-only Edgenet simulation with transaction signatures removed. The RPC can see account addresses and instruction data. Execution measurements rely on the RPC and do not prove finality.
- Replay the included public transfers and swap without a wallet. The [Agent Kit challenge examples](examples/quantum-readiness) include the ten Solana Quantum Readiness Challenges and Qavvi’s 167,059 CU devnet transfer.

## 0.31.0

- Review native USDC transfers between existing Solana token accounts and verify the amount received. The wallet still signs each payment. The post-quantum signature covers the review.
- Track SOL and USDC orders in SQLite or PostgreSQL. Recover pending orders from saved evidence and optionally require a second RPC provider to confirm settlement before crediting an order.
- Pin program and token authorities, require signed approvals for changes and replay a compressed history of observations.
- Verify either Intel TDX reviewer using the included measurement files. The release checks installed types, command-line tools and compatibility with 0.30.1.

## 0.31.0-rc.9 (source preview)

- Bundle the verification guide and measurement files for both approved Intel TDX reviewers. Repair links in the standalone SDK and check the packaged files offline.
- Complete TypeScript declarations for five existing helpers. Check every installed SDK entry point against its declarations and compare runtime exports with npm 0.30.1.
- Replay the Solana Kit and Pay Kit co-signing cases against the locally built SDK as well as the published baseline.
- Distinguish a delayed second provider from conflicting settlement records in the merchant example. Both outcomes withhold credit. The example never retries a payment.

## 0.31.0-rc.8 (source preview)

- [Pack and replay a complete authority history](scripts/authority-replay/README.md#carry-an-account-history-in-one-file) with one compressed file. Reviewers can verify exact record bytes and check sampling gaps without extracting the files.
- The installed CLI requires an independently supplied history digest for bundles. It refuses partial streams, trailing data and existing output paths.

## 0.31.0-rc.7 (source preview)

- [Require two Solana providers to agree](docs/settlement-witness.md) before crediting or reconciling a SOL or USDC order. Both SQLite and PostgreSQL support the same optional server configuration. The existing single-reader behavior remains the default.
- The [read-only comparison](examples/solana/merchant/corroborate.md) now shares the same payment checks. The [PostgreSQL suite](scripts/postgres-check) tests both assets and checks that no database transaction stays open during the second lookup.

## 0.31.0-rc.6 (source preview)

- [Collect one finalized authority observation](examples/solana/authority-watch/collect.md) into a private directory. The collector writes a complete batch, preserves drift for investigation and rejects a repeated slot.
- [Replay a requested slot interval](scripts/authority-replay/README.md#detect-missing-observations) and see which observations are missing. A separate history fingerprint detects changes to an approved archive.
- Run [the PostgreSQL check](scripts/postgres-check) to compare credit totals for SOL and USDC after a restart. It also checks that a missing account or mismatched order suppresses totals.

## 0.31.0-rc.5 (source preview)

- Compare [the same pinned authorities](examples/solana/authority-watch/corroborate.md) with fresh observations from two mainnet RPC endpoints. A changed account or a missing or stale read prevents a match.
- Check [a second provider’s transaction record](examples/solana/merchant/corroborate.md) against the SDK’s verified SOL or USDC payment. Both paths use the same signed-byte and balance checks. Agreement alone cannot prove consensus or authorize credit.
- [Audit merchant orders](examples/solana/merchant/audit.md) with exact integer totals by asset. Withhold the totals on conflicting orders or reused transaction IDs.
- These examples run from the Agent Kit checkout. The standalone package retains its existing verification API and fixed mainnet reader.

## 0.31.0-rc.4 (source preview)

- [Check an encrypted USDC payment archive](docs/usdc-recovery.md#from-the-terminal) from the terminal. Opt in to hardware and settlement verification with independent order terms.
- Share SOL and USDC orders across application instances using [PostgreSQL](docs/postgres-store.md) or keep using a local [SQLite ledger](docs/order-store.md). Both use the same review and settlement checks.
- Compare current order terms before displaying a receipt. The [HTTP handlers](examples/solana/merchant) enforce this check and support both ledgers.
- [Replay a directory of saved account observations](scripts/authority-replay) against a pinned baseline. Each captured slot is checked, including earlier changes that reverted.
- Exercise the [PostgreSQL restart checks](scripts/postgres-check), [SQLite contention tests](scripts/order-contention) and [offline Chromium checks](scripts/browser-check) from the source checkout.

## 0.31.0-rc.3 (source preview)

- [Require release approvals](docs/authority-checks.md) from multiple ML-DSA-65 keys before checking program deployments and mint controls. Applications pin their own signer policy and minimum release sequence.
- [Rehearse a USDC transfer](docs/usdc-rehearsal.md) with live hardware review and a disposable account in LiteSVM. The transfer stays local.
- [Save encrypted USDC recovery evidence](docs/usdc-recovery.md) and verify a payment after reopening the application.
- [Track SOL and USDC orders](docs/order-store.md) in a Node SQLite ledger. Reserve one signing attempt, credit once and inspect late payments without changing the ledger.

## 0.31.0-rc.2 (source preview)

- [Review native USDC payments](docs/usdc-guard.md) for existing Solana token accounts. The SDK checks the exact amount, mint and recipient before a single wallet signing attempt.
- Request disclosure consent before contacting the preflight RPC, including token account lookups. The separate wallet confirmation still comes after simulation.
- [Reconcile a USDC payment](docs/usdc-settlement.md) using the reviewed message, wallet signature, finalized balance changes and fee limit. Merchants handle durable credit.
- Run `qavvi-check-usdc` with a fresh blockhash and verified hardware. The command cannot send funds.
- [Check program and mint authorities in CI](examples/solana/authority-watch) with a pinned GitHub Action and a three-account mainnet policy.

## 0.31.0-rc.1 (source preview)

- [Read mainnet authority records](docs/authorities.md) for upgradeable programs, classic SPL and Token-2022 mints and SPL multisigs. Up to ten accounts share one finalized RPC context.
- [Pin the account set in CI](docs/authority-lock.md). Check the lock digest and reject drift in program bytes, deployment slots, role addresses and signer thresholds. Normal supply changes do not fail the check.
- Replay public mainnet and devnet observations offline. RPC state and consensus verification are distinct.

## 0.30.1

- Removed `elliptic` from the Capsules install. The [TDX verifier](docs/capsule-tdx.md) now uses Noble for browser P-256 verification. The three low-severity npm findings in 0.30.0 all traced to [one advisory](https://github.com/advisories/GHSA-848j-6mx2-7j84). The verifier only checks signatures.
- Install the Solana SDK with `npm install @qavvi/capsules`. The guides now link to the [public npm package](https://www.npmjs.com/package/@qavvi/capsules) and explain how to [verify a direct download](docs/solana-capsules.md#verify-an-sdk-archive).

## 0.30.0

- [Review a payment in React](docs/react.md) with the optional `@qavvi/capsules/react` hook and a runnable TypeScript example. The hook discards stale reviews on replacement, expiry and unmount. Wallet approval stays explicit.
- Authenticate server-side reviews with `@qavvi/capsules/payment/server` or set `QAVVI_API_KEY` for the payment CLI. Browser reviews never need a project key.
- [Recover an encrypted payment record](docs/mainnet-payments.md) and check it against finalized RPC data. Run `qavvi-check-payment --rehearse` for a live hardware review with disposable signing and execution in a local VM.

## 0.29.0

- Verify exact transaction signatures and inclusion in direct or ancestor blocks under draft SIMD-0772. The offline CLI compares independent Noble and OpenSSL certificate checks.
- Bootstrap epoch records from pinned replay exports and assemble transaction evidence from captured votes and data shreds.
- Add a synthetic three-epoch conformance example. Consensus under supplied pins, execution and activation are separate results.

## 0.28.0

- Inspect signed legacy, v0 and v2 transactions and enforce signer and projected size policies in CI.
- Benchmark signature-stripped simulations on pinned Edgenet. Rehearse a bounded test payment between fresh disposable accounts through a separate opt-in module.
- Match signed bytes against recorded or finalized execution, recompute supported transfer and swap balances, and replay a standard SOL payment locally with optional LiteSVM. [Read the guide](docs/readiness.md).

## 0.27.0

- Publish 32 pairs of Solana Edgenet transfers with signed bytes, recorded execution, poll observations and a digest. The repository-only runner uses disposable faucet wallets.
- Add a read-only benchmark verifier, paired statistics, and a signed v2 size inspector to the Capsules SDK. See the [method and trust limits](docs/benchmark.md).

## 0.26.0

- [Verify transaction inclusion and SOL settlement](docs/finality-settlement.md) against SIMD-0772 draft votes and Agave double Merkle block IDs. Build portable proofs from ordered data shreds.
- Check the exact signed transaction, replay location, expected recipient, amount, fees and balance changes. Supply trusted local execution or a separately pinned ML-DSA-44 replay receipt. Optionally check the original private Capsule review.
- Run `qavvi-verify-settlement --demo` for a synthetic block with a recorded LiteSVM transfer. Add `--replay` with the optional local VM installed to independently execute the transfer. Existing mainnet checks are unchanged.

## 0.25.0

- [Serve draft block proofs locally](docs/finality.md#run-a-local-proof-service). The Node service saves each accepted vote in SQLite before publishing its tally. It rechecks the entire journal on restart and stops on conflicting quorums.
- Use `fetchVerifiedFinality` in Node or a browser to verify a downloaded proof against independently selected epoch records and an exact block. The client rejects gaps, redirects and oversized responses.
- Run `qavvi-serve-finality --demo` to see a proof withheld and then verified using synthetic votes. The demo requires a POSIX filesystem and uses loopback only.

## 0.24.0

- [Collect and resume SIMD-0772 draft votes](docs/finality.md#capture-votes-and-resume-after-a-restart) across multiple blocks. Restore by checking every saved signature against separate validator records.
- Read length-prefixed datagrams from files, pipes or browser streams. Export a proof for an exact block after checking epoch continuity. Conflicting quorums halt reporting, including on replay.
- Use `qavvi-observe-finality --demo` for a synthetic restart and recovery. File storage requires a local POSIX directory and a separately retained digest. The SDK opens no validator connection.

## 0.23.0

- [Verify SIMD-0772 draft block proofs](docs/finality.md) in Node.js and browsers. Check ML-DSA-44 votes against independent epoch pins, require both stake thresholds and hold back later blocks across missing epochs.
- Decode registration accounts, collect v2 datagrams, export verified vote sets and replay portable bundles. Ancestor checks require authenticated parent links from the application.
- Run `qavvi-verify-finality --demo` to inspect a synthetic three-epoch replay offline. Payment settlement continues to use RPC.

## 0.22.0

- [Review a mainnet SOL payment](docs/mainnet-payments.md) against the exact amount, sender and recipient. The SDK verifies an Intel TDX worker and its ML-DSA-65 review before handing the message to a Wallet Standard wallet for Ed25519 signing.
- Match a finalized payment to a checkout on the server. The [SQLite example](examples/solana/payment-checkout.mjs) enforces single-use signing challenges and atomic order credit.
- Run `qavvi-check-payment` to test the live review service without a wallet or funds.

## 0.21.0

- Verify a [direct Edgenet exchange](docs/edgenet-swap.md) of test SOL for an SPL test token. Two ML-DSA-44 accounts signed one transaction. The buyer paid the fee.
- Add a separate native v2 [Capsule worker candidate](docs/edgenet-review.md). Its deployment requires independent hardware enrollment. Existing workers still review the equivalent transfer terms.

## 0.20.0

- Verify a [finalized native transfer on Edgenet](docs/edgenet.md). A single ML-DSA-44 signer sent the test SOL and paid the fee.
- Bind typed signatures to the address under the merged SIMD-0759 format. Earlier draft signatures require a new signature.
- Check native transfer bytes locally and bind them to an [Intel TDX review](docs/edgenet-review.md) of the same transfer terms.
- Plan and verify a [test SOL migration](docs/migration.md) with destination proof of control. Report cluster readiness separately for Edgenet and mainnet.

## 0.19.0

- Verify the deployed vault binary, upgrade authority, finalized accounts and Raydium settlement with the read-only SDK.
- Test an ML-DSA-44 authorized swap, collection of USDC and signed retirement in one Solana VM session.
- Add a separate [operator CLI](docs/vault-operator.md) for an isolated, capped pilot. The pilot requires a verified deployment, explicit authorizations and a funded identity.

## 0.18.0

- Read one mainnet Raydium WSOL/USDC pool through the SDK or local MCP bridge.
- [Rehearse a vault swap](docs/mainnet-pilot.md) with disposable ML-DSA-44 and Ed25519 keys. The pilot has no live signing or submission path.
- Check a signed test instruction against the experimental Rust vault, including the exact pool, recipient, minimum output, nonce and expiry.

## 0.17.0

- Connect a Node app or local desktop client to GLM 5.3 Flash over hybrid TLS. The [direct client](docs/near-direct.md) checks the GPU, the served certificate and the encrypted reply signature.
- Build a [dedicated Intel TDX inference worker](deploy/inference-tdx/README.md) with isolated Qwen3 inference, one-time ML-KEM-768 + X25519 keys and [independently verifiable receipts](docs/verify-inference.md).
- The separate Solana SDK stays at 0.16.0.

## 0.16.0

- Watch a Raydium pool locally and verify a hardware-signed devnet swap preview without a wallet. See the [price watch guide](docs/watch-swap.md).
- Enforce an optional minimum output in the swap instruction, Capsule policy and Vector authorization, including after a quote refresh.
- Read the same seven public pool accounts in the same order for both directions while quoting without trader accounts.

## 0.15.0

- Authorize a direct devnet Raydium swap with ML-DSA-44 via Vector, with a hardware-reviewed inner instruction and a separate conventional fee payer.
- Replay the public devnet proof offline and optionally verify finalized settlement through Solana RPC.
- Inspect the draft SIMD-0759 typed signature format offline, including a local ML-DSA-44 example.

## 0.14.0

- Preview a direct devnet swap from public pool reserves without a wallet, using the SDK or the local MCP bridge.
- Verify existing mainnet settlement in read-only mode with a pinned hardware review and a wallet signature. No mainnet signing or submission is included.

## 0.13.0

- Quote direct Raydium CPMM swaps from devnet reserves and recheck the minimum before signing.
- Verify the exact wallet-signed bytes, attested review, fee and token movements against finalized devnet settlement.

## 0.12.0

- Add a reproducible Dstack guest for encrypted, wallet-selected SOL, SPL and Raydium reviews. Separate measurement enrollment from request handling.
- Require a fresh proof before a padded, wallet-policy request leaves the client. Verify the signed worker identity, Intel endorsements and all four runtime measurements.
- Add local TDX verification for browsers, explicit key enrollment, and devnet checks for changed amounts, replay and finalized settlement.
- Keep the software service and fixed-policy TDX worker as separate profiles.

## 0.11.0

- Call confidential models from Node.js with `qavvi-agent-kit/confidential`. Pin a model, bound chat attempts and get verified GPU receipts without running a local HTTP server.
- Review SOL, classic SPL and direct Raydium messages through `@qavvi/capsules/hosted`. Encrypt both the message and wallet policy to a pinned software worker.
- Bind the hosted profile to its own signing identity. Keep hardware verification mandatory for requests that require it.
- Support one-use key consumption across worker replicas and verify hosted evidence in the existing wallet adapter, private archives and offline CLI.
- Test a changed agent payment and block a replay with the [wallet example](docs/agent-guard.md).

## 0.10.0

- Add optional wallet fee limits and simulation. Ask before sending transaction data to an RPC, then repeat the checks before signing.
- Verify finalized classic SPL transfers and direct Raydium CPMM swaps on devnet alongside SOL transfers. Use the new `--devnet-settlement` option for a read-only CLI check.
- Encrypt private reviews for storage and check them in memory in Capsule Check or the CLI. The trusted worker fingerprint and hardware requirements still apply.
- Run `qavvi-capsule-example` to compare an original swap with a changed one offline.

## 0.9.1

- Add the MIT license to the Agent Kit and the standalone Solana Capsules package.
- Update confidential inference verification for the reviewed NEAR AI gateway and worker deployments. Keep the existing checks for saved receipts.
- Explain when a model uses the requested output token limit before returning a visible answer.

## 0.9.0

- Serve encrypted reviews from a measured Intel TDX guest using Linux TSM or Dstack. Verify the guest before loading keys and require authenticated requests.
- Probe a hardware worker from an independent client. The devnet-only test command signs and submits a single native SOL transfer after explicit approval. Failed attestation stops the run.
- Verify a finalized devnet transfer against a private Capsule review, including the wallet signature, transaction bytes, fee and balance changes.

## 0.8.0

- Add a Solana Wallet Standard signing adapter with explicit consent, account checks and signature verification.
- Export private reviews and compare original messages with signed or unsigned transactions. Report changed fields and verify wallet signatures independently of the worker signature.
- Extend the CLI with binary message and transaction comparison. Preserve the public evidence format and require current hardware checks on TDX proofs.

## 0.7.0

- Check classic SPL Token transfers and direct Raydium CPMM exact-input swaps. Validate account state before and after consent and require an exact message match.
- Support hardware-bound worker manifests through Intel TDX. Verify the challenge, worker keys, measured guest and current Intel collateral in the app and wallet. Require trusted measurement pins to check hardware evidence with the CLI.
- Add typed transaction builders, an offline token and swap example and an opt-in TDX deployment test. Existing native SOL v1 evidence remains verifiable.

## 0.6.0

- Add Qavvi Capsules for private reviews of single native SOL transfers. Support legacy and v0 messages with static accounts.
- Add signed transfer commitments, wallet consent and exact message checks, a durable SQLite challenge store and a verifier for archived evidence.
- Ship a standalone TypeScript-compatible package with browser and HTTP adapters. The wallet retains signing authority.

## 0.4.0

- Add gateway cancellation and status methods, plus the `cancel_service_call` MCP tool.
- Add explicit paid submission with an externally signed x402 transaction and request-bound wallet authorization.
- Add a checkout-consent message helper; no wallet keys or automatic signing.
- Document durable single-use gateway approvals, replay checks and uncertain outcomes.

## 0.3.0 — 2026-12-06

- Bind reviewed requests to gateway-issued tokens; stop when input, method or service configuration changes.
- Remove the local MCP direct-call bypass. Keep explicit approval and single-use session execution.
- Add CLI prepare/save/review/approve flow and require review tokens in the low-level client.
- Document the client-approval, replay, provider-trust and separate-payment boundaries.

Breaking: direct calls now require review. See docs/reviewed-calls.md for migration.

## 0.2.0 — 2026-11-05

- Add schema validation, expiring review plans, quote-change detection and single-use execution.
- Expose prepare/execute through MCP and a reusable JavaScript API.
- Return local observation receipts without automatic payments or retries.
- Update validation dependencies and add workflow coverage.

## 0.1.0 — 2026-11-03

- Extract Qavvi's CLI and service-manifest signing utilities into a dedicated kit.
- Add a local stdio MCP bridge and reusable gateway client.
- Add setup guides, security boundaries, examples and automated checks.
- Return payment challenges without automatic spending.
