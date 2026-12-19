# Architecture

The Agent Kit runs in your app, on your computer or on a worker you operate. [Qavvi Wallet](wallet.md) uses Capsules to review Solana payments. [Moss](https://qavvi.xyz/chat) uses Qavvi’s AI services. Start with [the integration guide](what-is-qavvi.md) to choose a route.

## Solana Capsules

The [Capsules SDK](solana-capsules.md) encrypts a transaction message and policy for a review worker. The [mainnet SOL integration](mainnet-payments.md) checks the worker’s identity and [Intel TDX evidence](capsule-tdx.md) against the release pins before encryption. The worker reviews the transfer and signs a receipt with ML-DSA-65.

The [wallet adapter](capsule-wallet.md) checks the review against the exact message, policy and fresh challenge. The user approves the payment and the connected wallet signs with Ed25519. Simulation shares the transfer with the RPC provider. Settlement is public.

Your app submits the signed bytes and can [compare the finalized payment](capsule-settlement.md) with the original review. Only a trusted verifier should receive a private review. The public transaction alone cannot establish what the worker reviewed.

## AI inference

For a desktop client that supports OpenAI Chat Completions, choose a relay and configure its base URL and local bearer key. Keep the relay on loopback. The client and relay both handle plaintext.

| Local endpoint | Destination | Verification |
| --- | --- | --- |
| `http://127.0.0.1:4107/v1` | [Confidential GPU](private-relay.md) through Qavvi | The relay checks hardware evidence before encrypting the prompt to the model worker. It checks the worker’s signature before releasing the reply. This route uses classical encryption. Qavvi sees routing and usage metadata. |
| `http://127.0.0.1:4110/v1` | [Direct GLM](near-direct.md) with your NEAR account | The relay requires hybrid TLS with a fresh attested certificate binding and a signed encrypted exchange. The worker sees the full prompt. |
| `http://127.0.0.1:4109/v1` | [Paired worker](private-worker.md) running a local model | The relay checks your trusted worker fingerprint. The worker signs a fresh hybrid ML-KEM-768 and X25519 key and signs the encrypted exchange with ML-DSA-65. The model host can read the text. There is no hardware attestation. |
| `http://127.0.0.1:4108/v1` | [External provider](local-gateway.md) under your own account | You review the masked request on your device before dispatch. The provider sees the approved text. Your gateway signs a local record. |

For a hosted integration, [the sealed client](sealed-client.md) encrypts each request to a pinned Qavvi gateway key and checks the gateway’s ML-DSA-65 receipt. The gateway decrypts the request before forwarding it to the provider. A [receipt](sealed-protocol.md) authenticates the gateway’s account of the encrypted exchange. It cannot establish the provider’s identity, hardware or data retention.

The [standard streaming API](https://qavvi.xyz/docs?topic=models) at `https://qavvi.xyz/api/ai/v1` accepts ordinary text requests over HTTPS. Qavvi and the upstream provider can read the text. This API issues no signed inference receipt.

## Agent tools and checkout

The [local MCP bridge](mcp-tools-reference.md) and CLI use the hosted service registry. The [review workflow](reviewed-calls.md) validates the input, obtains a signed single-use review and rechecks the quote before dispatch. Keep client approval enabled. Ordinary service requests pass through Qavvi to the provider.

Participating POST providers can use [protected calls](post-quantum-protocol.md). The client pins the provider’s identity, signs the reviewed request and verifies the provider’s response signature. A provider signature and a gateway receipt have different signers.

An HTTP 402 challenge requires [separate payment approval](access-and-pricing.md). The payer’s wallet signs the transaction and the request-specific authorization. The local MCP bridge never pays automatically. Check the recorded outcome before retrying a timed-out call.

## Source and history

The [Agent Kit history](https://github.com/qavvi/qavvi-agent-kit/commits/main/) starts with the [CLI and MCP extraction](https://github.com/qavvi/qavvi-agent-kit/commit/f9be791aa69db48eb58d17f5e45c85fcfb292961) from the separate website repository. The [installation guide](README.md#install-the-agent-kit) covers the public checkout and the standalone Solana SDK.
