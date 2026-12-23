# What is Qavvi?

Qavvi builds **post-quantum infrastructure for Solana**. Developers use the [Capsules SDK](solana-capsules.md) to check payments before a wallet signs, verify what settled and test how their apps will handle [Solana’s new signature format](https://solana.com/upgrades/post-quantum-transaction-signing).

## From checkout to settlement

An agent prepares a SOL payment for an invoice. How can your checkout tell whether the agent chose the right recipient? Use the merchant address and amount from your own order as the rules for a Capsule.

1. Encrypt the proposed transfer and your payment rules for a verified Intel TDX worker. The worker checks them and signs its review with ML-DSA-65.
2. Match the exact transaction bytes to the signed review before the user approves. On mainnet, their wallet signs with Ed25519.
3. Check the finalized public payment against the review and your order before delivering the purchase. Fee checks and simulation expose transaction details to the RPC provider. Your server relies on RPC for finality.

[Send a single SOL transfer in Qavvi Wallet](wallet.md), [add a review to React](react.md) or [rehearse a payment without spending SOL](mainnet-payments.md#rehearse-a-payment-without-moving-sol).

## Preparing for native post-quantum signing

On Solana’s Edgenet test network, an ML-DSA-44 account can sign the transfer and pay the fee. You can [review a v2 test payment](edgenet-review.md) and [verify a recorded transaction offline](edgenet.md). The signature format changes, but your app still needs to compare the payment to the original invoice.

## Choose what you want to protect

| Your goal | Where to start | What to check |
| --- | --- | --- |
| Accept a mainnet SOL payment | [Payment guide](mainnet-payments.md) | The Intel TDX worker signs its review with ML-DSA-65. The connected wallet signs the public transfer with Ed25519. Your server checks the finalized payment against the review and checkout terms. |
| Accept native USDC with the [Capsules SDK](README.md#install-the-solana-sdk) | [USDC checkout](usdc-guard.md) and [settlement](usdc-settlement.md) | Check the mint, both wallet owners, existing token accounts and exact amount. Confirm that the recipient received the funds. |
| Recover an interrupted checkout | [SQLite](order-store.md) or [PostgreSQL](postgres-store.md) | Compare the order terms and saved payment signature before fulfillment. If the outcome is unclear, reconcile the original payment without requesting another signature. |
| Catch an unapproved program upgrade | [Authority locks](authority-lock.md) and [signed approvals](authority-checks.md) | Pin mint permissions, multisig members and deployed program hashes. Require the designated reviewers to approve changes. |
| Catch a changed recipient or a lower devnet swap minimum before signing | [Solana Capsules](solana-capsules.md) | The wallet compares the final message bytes with the signed review and checks the policy again. |
| Test a wallet upgrade in CI | [Readiness](readiness.md) and [benchmark](benchmark.md) | Verify existing signed bytes, estimate how much space each v2 signer needs and simulate separately on Edgenet. |
| Budget post-quantum transactions | [Compute toolkit](quantum.md) and [Vector signatures](vector.md) | Measure program CU, verify signed instructions and compare similar transactions in CI. |
| Prototype independent finality checks | [Consensus](consensus.md) | Reproduce draft SIMD-0772 checks with synthetic votes. Live proofs require independently authenticated network data. |
| Send a prompt to a remote model while keeping the text out of Qavvi’s relay | [Confidential GPU relay](private-relay.md) | Your local client checks hardware evidence and encrypts to the model worker. The worker reads the prompt. This route uses classical cryptography. |
| Use post-quantum protection with a model you run | [Paired worker](private-worker.md) | Compare the worker fingerprint independently. Each request uses a fresh hybrid encryption key. The worker and local model can read the text. |
| Get a signed record from a hosted model request | [Sealed inference](sealed-client.md) | Qavvi signs the encrypted exchange. The gateway decrypts the request and the downstream provider can read it. |
| Control which tools an agent can call | [MCP setup](client-setup/README.md) and [reviewed calls](reviewed-calls.md) | Inspect the destination, input and price before approving each call. Payments require separate wallet authorization. |

## Try it locally

[Install the Solana SDK](README.md#install-the-solana-sdk) and run `npx --no-install qavvi-check-payment` for a live hardware review using example accounts and a current mainnet blockhash. It requires no wallet or funds. To check an existing transaction, [verify a saved Wallet review](mainnet-payments.md#verify-a-wallet-payment-from-the-terminal).

For AI requests, use [Moss](https://qavvi.xyz/chat), start with the [offline privacy checks](private-inference.md) or [connect an app](https://qavvi.xyz/developers). See the [architecture guide](architecture.md) for the keys, software and operators each route relies on.
