# Qavvi Agent Kit documentation

[Choose an integration](what-is-qavvi.md) · [Understand the architecture](architecture.md) · [Open the developer portal](https://qavvi.xyz/developers)

## Install the Solana SDK

Install [`@qavvi/capsules` from npm](https://www.npmjs.com/package/@qavvi/capsules) in your app. For a live hardware review, use Node.js 24.22.1 or later on macOS or Linux.

```sh
npm install @qavvi/capsules
npx --no-install qavvi-check-payment
```

The [payment check](mainnet-payments.md#check-the-integration) uses example accounts and sends no funds. For a direct download, [verify the SDK archive](solana-capsules.md#verify-an-sdk-archive).

## Install the Agent Kit

Use the full GitHub checkout for the MCP bridge, confidential AI tools and repository examples. The core CLI and MCP bridge support Node.js 22 or later. Use Node.js 24.22.1 or later for the relays and hardware checks.

```sh
git clone https://github.com/qavvi/qavvi-agent-kit.git
cd qavvi-agent-kit
npm ci --ignore-scripts
```

Run `npm run capsules:payment` from the checkout root for the same hardware check. Examples in this repository import `qavvi-agent-kit/solana`. In your app, import `@qavvi/capsules`.

## Post-Quantum Benchmark

- [Test your own signed transactions, benchmark on Edgenet and replay a SOL payment](readiness.md).
- [Reproduce the Edgenet measurements and check a v2 transaction budget](benchmark.md). [Open the public dashboard](https://qavvi.xyz/benchmark).

## Solana block finality

- [Check consensus without RPC](consensus.md). [Verify an example in your browser](https://qavvi.xyz/consensus).
- [Build epoch pins from trusted replay](finality-bootstrap.md) and [assemble a proof from raw votes and data shreds](consensus-build.md).

- [Verify transaction inclusion and SOL settlement](finality-settlement.md). Run `npm run capsules:verify-settlement -- --demo` for a synthetic block and a transfer executed locally in LiteSVM.
- [Serve proofs locally and verify them independently](finality.md#run-a-local-proof-service). Run `npm run capsules:serve-finality -- --demo` for a synthetic SQLite recovery and loopback check.
- [Capture and replay draft validator votes](finality.md#capture-votes-and-resume-after-a-restart). Test a restart with `npm run capsules:observe-finality -- --demo` in the Agent Kit checkout.
- [Verify SIMD-0772 draft proofs offline](finality.md). Test synthetic votes, stream datagrams and check quorum across epochs.

## Solana payments

- [Run a live hardware review in React and TypeScript](react.md)
- [Use an optional project key from a Node server](react.md#optional-project-usage-in-nodejs)
- [Rehearse payment signing and recovery in a local VM](mainnet-payments.md#rehearse-a-payment-without-moving-sol)
- [Send real SOL with a connected wallet and check settlement](wallet.md#send-sol-on-mainnet)
- [Match a saved Wallet review to a finalized payment from the terminal](mainnet-payments.md#verify-a-wallet-payment-from-the-terminal)
- [Integrate a hardware review, wallet approval and server-side payment claim](mainnet-payments.md)
- [Run the SQLite checkout example](../examples/solana/payment-checkout.mjs)
- [Create an Edgenet wallet and send test SOL with ML-DSA-44](wallet.md#try-edgenet-with-test-sol)

## AI inference and verification

- [Direct confidential chat from Node.js](confidential-client.md)
- [Confidential GPU relay for OpenAI-compatible apps](private-relay.md)
- [Pair your own model worker and verify a signed reply](private-worker.md)
- [Sealed inference CLI and SDK](sealed-client.md)
- [Sealed protocol and trust boundaries](sealed-protocol.md)
- [Review external provider calls](local-gateway.md)
- [Confidential GPU receipts](gpu-receipts.md)
- [Offline privacy checks and source hashes](private-inference.md)

## Solana transaction checks

- [Qavvi Capsules for Solana](solana-capsules.md)
- [Run a hosted review and catch a changed payment](solana-capsules.md#hosted-review)
- [Check an agent payment before signing](agent-guard.md)
- [Capsule Check and private reviews](capsule-check.md)
- [Solana Wallet Standard](capsule-wallet.md)
- [Hardware-only devnet test and settlement verification](capsule-devnet.md)
- [Authenticated Intel TDX worker](capsule-tdx-worker.md)
- [Intel TDX attestation for Solana Capsules](capsule-tdx.md)

## Local tools and signed agents

- [Schedule signed agents locally](schedule.md)
- [Local English voice transcription](local-speech.md)
- [Offline embeddings and reranking](local-search.md)
- [Check Qavvi Offline and local model files](offline-app.md)
- [Verify team proofs offline](team-proofs.md)
- [Verify a signed Studio agent offline](studio.md)

## Agent tools and payments

- [Connect an MCP client](client-setup/README.md)
- [MCP tools](mcp-tools-reference.md)
- [Reviewed service calls](reviewed-calls.md)
- [Protected provider calls](post-quantum-protocol.md)
- [Access and pricing](access-and-pricing.md)
- [Examples](../examples/README.md)

## Security

- [Threat model](../THREAT_MODEL.md)
- [Security review](security-review.md)
- [Report a vulnerability](../SECURITY.md)
