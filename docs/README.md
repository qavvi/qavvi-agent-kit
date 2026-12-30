# Qavvi Agent Kit documentation

**Post-quantum infrastructure for Solana.** Use the Capsules SDK to review [SOL](mainnet-payments.md) and [native USDC](usdc-guard.md) payments, [check program and token permissions](authority-lock.md) or [test wallet compatibility](readiness.md).

[Choose an integration](what-is-qavvi.md) · [Understand the architecture](architecture.md) · [Open the developer portal](https://qavvi.xyz/developers)

## Install the Solana SDK

Install [`@qavvi/capsules` from npm](https://www.npmjs.com/package/@qavvi/capsules) in your app. For a live hardware review, use Node.js 24.22.1 or later on macOS or Linux.

```sh
npm install @qavvi/capsules@0.38.0
npx --no-install qavvi-check-payment
```

The [payment check](mainnet-payments.md#check-the-integration) uses example accounts and sends no funds. For a direct download, [verify the SDK archive](solana-capsules.md#verify-an-sdk-archive).

## Check a wallet handoff

Use `verifyWalletCompatibility` from `@qavvi/capsules/wallet-lab` with your own [Solana Kit and web3.js previews](../tests/interop/wallet-lab/package.json). Compare a signed Solana v2 transaction offline and [check the sender and fee payer separately](readiness.md#check-the-sol-sender-separately) for a sponsored SOL transfer.

## Measure post-quantum transactions

Use the [compute toolkit](quantum.md) to compare program CU, enforce budget limits in CI and simulate native ML-DSA-44 transactions on Edgenet. For Vector v1 transactions on devnet, [verify member authorization](vector.md) and [check the swap output](vector-settlement.md) against the signed minimum.

<a id="build-the-031-sdk"></a>
## Build the SDK from source

Use a trusted Agent Kit checkout on macOS or Linux. Use tag `v0.38.0` to build this release. The checkout also includes the [Wallet Compatibility Lab](../tests/interop/wallet-lab/README.md) and its separate lockfile.

```sh
npm ci --ignore-scripts &&
  npm run capsules:pack &&
  version=$(node -p "require('./package.json').version") &&
  archive="$PWD/qavvi-capsules-$version.tgz"
```

In the same terminal, change to your application directory. Install the archive once. Skip the install if you already have that build.

```sh
npm install --ignore-scripts --save-exact "${archive:?Build the SDK archive first}" &&
  npx --no-install qavvi-check-usdc
```

The command verifies an encrypted review of an unsigned 1 USDC transfer. It never connects a wallet or sends a payment. Use `npm ls @qavvi/capsules` to see which version your app resolved. Keep the archive available at the path recorded in the lockfile for repeat installs.

## Check a Launchpad project

[Verify a downloaded project history](project-history.md), save a checkpoint and identify later link changes, signing key rotations and treasury approvals. Replay a mainnet launch and [compare the creator and fee split](project-history.md#compare-the-creator-and-fee-split) with independent account observations.

## Check a deployment before release

1. [Read the public accounts](authorities.md) and [pin a baseline](authority-lock.md) for program code, mint permissions and multisig signers.
2. [Set a signing policy](authority-approval.md) and [verify ML-DSA-65 approvals in CI](authority-checks.md) before allowing a change.
3. [Replay the recorded slots](../scripts/authority-replay/README.md) to find changes and sampling gaps. Each observation relies on the RPC that supplied it.

## Install the Agent Kit

Use the full GitHub checkout for the MCP bridge, confidential AI tools and repository examples. The core CLI and MCP bridge support Node.js 22 or later. Use Node.js 24.22.1 or later for the relays and hardware checks.

```sh
git clone https://github.com/qavvi/qavvi-agent-kit.git
cd qavvi-agent-kit
npm ci --ignore-scripts
```

Run `npm run capsules:payment` from the checkout root for the same hardware check. Examples in this repository import `qavvi-agent-kit/solana`. In your app, import `@qavvi/capsules`.

## Solana payments

On mainnet the Intel TDX worker signs a payment review with ML-DSA-65. The user approves the exact SOL or USDC transfer in their Ed25519 wallet. Your server checks the public payment against its own order using finalized RPC data.

- [Try USDC in a local VM](usdc-rehearsal.md), [connect your wallet](usdc-guard.md), [verify settlement](usdc-settlement.md) and [recover a payment](usdc-recovery.md).
- Track both assets with [SQLite](order-store.md) or [PostgreSQL](postgres-store.md). See the [merchant HTTP handlers](../examples/solana/merchant/README.md) for the browser and server integration.
- [Require a second RPC](settlement-witness.md) before crediting an order. The default uses one provider.

- [Run a live hardware review in React and TypeScript](react.md)
- [Use an optional project key from a Node server](react.md#optional-project-usage-in-nodejs)
- [Rehearse payment signing and recovery in a local VM](mainnet-payments.md#rehearse-a-payment-without-moving-sol)
- [Send real SOL with a connected wallet and check settlement](wallet.md#send-sol-on-mainnet)
- [Match a saved Wallet review to a finalized payment from the terminal](mainnet-payments.md#verify-a-wallet-payment-from-the-terminal)
- [Integrate a hardware review, wallet approval and server-side payment claim](mainnet-payments.md)
- [Run the SQLite checkout example](../examples/solana/payment-checkout.mjs)

## Native post-quantum signing on Edgenet

Test [Solana’s v2 transaction format](https://solana.com/upgrades/post-quantum-transaction-signing) on Edgenet. Use test assets only.

- [Create an Edgenet wallet and send test SOL with ML-DSA-44](wallet.md#try-edgenet-with-test-sol)
- [Check an unsigned v2 transfer in Intel TDX](edgenet-review.md)
- [Verify a transfer where the ML-DSA-44 signer also paid the fee](edgenet.md)
- [Check both sides of a direct test exchange](edgenet-swap.md)
- [Test account migration](migration.md) and [inspect signer types](typed-signers.md)

## Post-Quantum Benchmark

- [Test your own signed transactions, benchmark on Edgenet and replay a SOL payment](readiness.md).
- [Reproduce the Edgenet measurements and check a v2 transaction budget](benchmark.md). [Open the public dashboard](https://qavvi.xyz/benchmark).

## Solana block finality

- [Check post-quantum registration and peer votes](simd-0772.md) against the merged proposal.
- [Rehearse a purchase with a creator lock](launch-guard.md) in the local Solana VM.

The older tools below implement draft SIMD-0772 checks against synthetic examples. Live verification requires authenticated epoch records, validator votes and inclusion evidence. Mainnet checkout uses RPC finality.

- [Check consensus without RPC](consensus.md). [Verify an example in your browser](https://qavvi.xyz/consensus).
- [Build epoch pins from trusted replay](finality-bootstrap.md) and [assemble a proof from raw votes and data shreds](consensus-build.md).
- [Verify transaction inclusion and SOL settlement](finality-settlement.md). Run `npm run capsules:verify-settlement -- --demo` for a synthetic block and a transfer executed locally in LiteSVM.
- [Serve proofs locally and verify them independently](finality.md#run-a-local-proof-service). Run `npm run capsules:serve-finality -- --demo` for a synthetic SQLite recovery and loopback check.
- [Capture and replay draft validator votes](finality.md#capture-votes-and-resume-after-a-restart). Test a restart with `npm run capsules:observe-finality -- --demo` in the Agent Kit checkout.
- [Verify SIMD-0772 draft proofs offline](finality.md). Test synthetic votes, stream datagrams and check quorum across epochs.

## Solana transaction checks

- [Qavvi Capsules for Solana](solana-capsules.md)
- [Run a hosted review and catch a changed payment](solana-capsules.md#hosted-review)
- [Check an agent payment before signing](agent-guard.md)
- [Capsule Check and private reviews](capsule-check.md)
- [Solana Wallet Standard](capsule-wallet.md)
- [Hardware-only devnet test and settlement verification](capsule-devnet.md)
- [Authenticated Intel TDX worker](capsule-tdx-worker.md)
- [Intel TDX attestation for Solana Capsules](capsule-tdx.md)

## AI inference and verification

- [Direct confidential chat from Node.js](confidential-client.md)
- [Confidential GPU relay for OpenAI-compatible apps](private-relay.md)
- [Pair your own model worker and verify a signed reply](private-worker.md)
- [Sealed inference CLI and SDK](sealed-client.md)
- [Sealed protocol and trust boundaries](sealed-protocol.md)
- [Review external provider calls](local-gateway.md)
- [Confidential GPU receipts](gpu-receipts.md)
- [Offline privacy checks and source hashes](private-inference.md)

## Local tools and signed agents

- [Schedule signed agents locally](schedule.md)
- [Local English voice transcription](local-speech.md)
- [Offline embeddings and reranking](local-search.md)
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
