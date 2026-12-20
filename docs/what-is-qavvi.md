# What is Qavvi?

Qavvi Capsules encrypt Solana transactions for review before a wallet signs. Use the [Capsules SDK](solana-capsules.md) in your app or [Qavvi Wallet](wallet.md) to send SOL. The Agent Kit also supports confidential AI requests, signed replies and tool calls. [Moss](https://qavvi.xyz/chat) is Qavvi’s chat app.

## Choose what you want to protect

| Your goal | Where to start | What to check |
| --- | --- | --- |
| Accept a mainnet SOL payment | [Payment guide](mainnet-payments.md) | The Intel TDX worker signs its review with ML-DSA-65. The connected wallet signs the public transfer with Ed25519. Your server checks the finalized payment against the review and checkout terms. |
| Catch a changed recipient or swap minimum before signing | [Solana Capsules](solana-capsules.md) | The wallet compares the final message bytes with the signed review and checks the policy again. |
| Send a prompt to a remote model while keeping the text out of Qavvi’s relay | [Confidential GPU relay](private-relay.md) | Your local client checks hardware evidence and encrypts to the model worker. The worker reads the prompt. This route uses classical cryptography. |
| Use post-quantum protection with a model you run | [Paired worker](private-worker.md) | Compare the worker fingerprint independently. Each request uses a fresh hybrid encryption key. The worker and local model can read the text. |
| Get a signed record from a hosted model request | [Sealed inference](sealed-client.md) | Qavvi signs the encrypted exchange. The gateway decrypts the request and the downstream provider can read it. |
| Control which tools an agent can call | [MCP setup](client-setup/README.md) and [reviewed calls](reviewed-calls.md) | Inspect the destination, input and price before approving each call. Payments require separate wallet authorization. |

## Try it locally

[Install the Solana SDK](README.md#install-the-solana-sdk) and run `npx --no-install qavvi-check-payment` for a live hardware review using example accounts and a current mainnet blockhash. It requires no wallet or funds. To check an existing transaction, [verify a saved Wallet review](mainnet-payments.md#verify-a-wallet-payment-from-the-terminal).

For AI requests, start with the [offline privacy checks](private-inference.md) or [connect an app](https://qavvi.xyz/developers). See the [architecture guide](architecture.md) for the keys, software and operators each route relies on.
