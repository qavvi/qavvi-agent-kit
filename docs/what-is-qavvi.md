# What is Qavvi?

Qavvi gives developers ways to encrypt AI requests, verify signed replies and check Solana transactions before a wallet signs. [Moss](https://chat.qavvi.xyz/) is Qavvi’s chat app. You can use the same infrastructure in your own app with the Agent Kit.

## Choose what you want to protect

| Your goal | Where to start | What to check |
| --- | --- | --- |
| Send a prompt to a remote model while keeping the text out of Qavvi’s relay | [Confidential GPU relay](private-relay.md) | Your local client checks hardware evidence and encrypts to the model worker. The worker reads the prompt. This route uses classical cryptography. |
| Use post-quantum protection with a model you run | [Paired worker](private-worker.md) | Compare the worker fingerprint independently. Each request uses a fresh hybrid encryption key. The worker and local model can read the text. |
| Get a signed record from a hosted model request | [Sealed inference](sealed-client.md) | Qavvi signs the encrypted exchange. The gateway decrypts the request and the downstream provider can read it. |
| Catch a changed recipient or swap minimum before signing | [Solana Capsules](solana-capsules.md) | The wallet compares the final message bytes with the signed review and checks the policy again. |
| Control which tools an agent can call | [MCP setup](client-setup/README.md) and [reviewed calls](reviewed-calls.md) | Inspect the destination, input and price before approving each call. Payments require separate wallet authorization. |

## Try it locally

Follow the [installation steps](README.md#install-the-agent-kit) and run `npm run capsules:demo`. The demo changes a transfer by one lamport. The wallet check rejects the altered message, accepts the original once and blocks reuse. It uses synthetic data and needs no wallet, network connection or funds after installation.

For AI requests, start with the [offline privacy checks](private-inference.md) or [connect an app](https://qavvi.xyz/developers). See the [architecture guide](architecture.md) for the keys, software and operators each route relies on.
