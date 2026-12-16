# Qavvi Agent Kit documentation

[Choose an integration](what-is-qavvi.md) · [Understand the architecture](architecture.md) · [Open the developer portal](https://qavvi.xyz/developers)

## Install the Agent Kit

Use Node.js 24.22.1 or later for the relays and hardware checks. The core CLI and MCP bridge support Node.js 22 or later. The full kit is distributed through GitHub. To install only the Solana SDK in your app, use the [standalone download](solana-capsules.md#install).

```sh
git clone https://github.com/qavvi/qavvi-agent-kit.git
cd qavvi-agent-kit
npm ci --ignore-scripts
```

Run the examples from the checkout root. Imports such as `qavvi-agent-kit/solana` use the checkout’s own package name. The standalone SDK uses `@qavvi/capsules` after you install the archive. Neither package is published on the npm registry.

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
