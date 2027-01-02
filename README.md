[![Qavvi. Post-quantum infrastructure for Solana. Install @qavvi/capsules from npm.](assets/capsules-sdk.jpg)](https://qavvi.xyz/developers)

# Qavvi Capsules SDK

Add encrypted payment reviews to your Solana app. Sealed hardware checks your recipient and amount, then signs the review with ML-DSA-65. The SDK stops the handoff to the wallet if the transaction changes. After payment, your server can match the finalized transfer to the original order.

[Get started](#try-a-capsule) · [Compute toolkit](docs/quantum.md) · [React guide](docs/react.md) · [Solana Readiness Action](https://github.com/qavvi/solana-readiness-action) · [All docs](docs/README.md) · [$QAVVI token](#qavvi-token)

## Verify a completed mainnet transfer

[Replay the public audit](examples/solana/public-payment/README.md) of a **0.047729801 SOL** payment. Check the wallet signature, balance changes and position in the finalized block. Then verify the Intel TDX report and ML-DSA-65 signature on the audit Qavvi created after settlement. Solana RPC supplies finality. After installing the SDK below, run the [two verification commands](examples/solana/public-payment/README.md#replay-the-checks) without connecting a wallet.

## Try a Capsule

Install [`@qavvi/capsules` from npm](https://www.npmjs.com/package/@qavvi/capsules) in a new project with Node.js 24.22.1 or later on macOS or Linux.

```sh
npm install @qavvi/capsules@0.38.0
npx --no-install qavvi-check-payment
```

This runs a live encrypted review with example accounts and a fresh mainnet blockhash. The SDK verifies the Intel TDX worker and its ML-DSA-65 signature on the review. No wallet, transaction signature or funds required.

[Verify live hardware](https://qavvi.xyz/#capsules) · [Verify a downloaded proof](docs/tdx/README.md#verify-a-proof-from-the-developer-console) · [Verify an SDK archive](docs/solana-capsules.md#verify-an-sdk-archive)

Run `npx --no-install qavvi-check-usdc` to review a native USDC payment without moving funds. For the MCP bridge, confidential AI tools and repository examples, [install the full Agent Kit from GitHub](docs/README.md#install-the-agent-kit).

## Test a wallet against Solana v2

The [Wallet Compatibility Lab](tests/interop/wallet-lab/README.md) checks your signed transaction locally with Capsules, Kit and web3.js. Compare 38 signed files against [Solana Go's draft v2 reader](tests/interop/solana-go/README.md) or run eight new sponsored transfers offline. The lab checks the sender and fee payer independently, including when only one uses ML-DSA-44.

- [Reproduce the stable reader results](tests/interop/wallet-lab/README.md#test-the-stable-reader-against-solpq) on SolPQ's public transactions. All seven IDs match. The reader accepts v2 files up to 8 KiB.
- [Measure signed metered payment channels](tests/interop/payment-channels/README.md). Adding a sponsor to a seal with cleanup took the test transaction from 6,433 to 10,199 bytes.
- [Compare three SIMD-0772 verifiers](tests/interop/simd0772/README.md). Replay a vote that arrives after a key rotation and see where the stake totals diverge.
- [Recover a dropped PQPay receipt after restarting](examples/pqpay/README.md#recover-a-dropped-receipt-offline) with an archived payment and a mock merchant.

## Protocol research in this repository

With Capsules 0.38.0, [check a transaction’s ID and file hash](docs/quantum.md) before Edgenet simulation or [gate network access on a local budget check](docs/readiness.md). For an archived mainnet SOL payment, [compare two records and replay the agreed transaction in LiteSVM](examples/solana/public-payment/README.md#pin-both-records-before-comparing).

- [Bind the wallet signature to a signed receipt](examples/solana/payment-anchor/README.md). In LiteSVM, a re-signed memo edit passes simulation but fails Qavvi’s receipt check. This local experiment uses live Intel TDX hardware.
- [Project history](docs/project-history.md) lets you save a token's signed record and see what changed. [Compare two exports](docs/project-history.md#compare-two-signed-exports) to locate the first conflicting record, or [require review in CI](docs/project-history.md#require-review-in-ci) when a project changes its links, rotates a key or signs a treasury approval. Replay [Qavvi’s registration](tests/fixtures/project-qavvi.json), [check a launch transaction](docs/project-history.md#reproduce-a-mainnet-comparison) and [compare the creator and fee split](docs/project-history.md#compare-the-creator-and-fee-split) with mainnet observations.
- [Launch Guard](docs/launch-guard.md) checks a creator’s token lock inside a purchase in a local Solana VM. [Replay the signed order](docs/launch-guard.md#replay-a-guarded-purchase) and [check the lock at the sale slot](docs/launch-guard.md#check-the-lock-at-the-sale-slot) against a separately pinned snapshot of the guard, mint and vault.
- [SIMD-0772](docs/simd-0772.md) reproduces all six voting key registration sizes and checks both stake thresholds. [Replay peer votes across epochs](docs/simd-0772.md#replay-peer-votes-across-epochs) to see why a later block has to wait for a missing proof, even after a key rotation.
- [Compare how JavaScript and Rust handle split votes and retries](tests/fixtures/simd0772/peer/README.md), [verify a signed key removal request](docs/vote-registration.md) or [plan a staged signer migration](docs/readiness.md#plan-a-signer-migration-in-stages). These checks run offline from this checkout.

**Available in 0.37.0.** [Verify a completed mainnet payment and its hardware audit offline](examples/solana/public-payment/README.md#verify-the-hardware-audit-offline). One file carries the public transfer record, Qavvi’s ML-DSA-65 audit and time-limited Intel verification data. Check it against a trusted transaction signature and file digest, then compare another RPC record if you have one. The audit happened after settlement. Finality still relies on RPC.

You can also [check archived creator and fee accounts](docs/project-history.md#replay-an-archived-account-file-in-the-cli) and see whether [Launch Guard’s reported block time](docs/launch-guard.md#check-the-lock-at-the-sale-slot) matches the pinned VM snapshot.

## Measure post-quantum transactions

Check a signed transaction, see how many compute units (CU) it consumed and set a budget for your next build. Run this offline against the Edgenet transfer included with the SDK.

```sh
npx --no-install qavvi-quantum verify node_modules/@qavvi/capsules/benchmarks/readiness-transfer.json --max-cu 165
```

The SDK verifies the ML-DSA-44 fee payer signature. The archived RPC record reports 150 CU for the transfer instruction. With 10% headroom the recommended limit is 165 CU. Native signature processing is outside that measurement. The record alone cannot prove consensus finality.

[Compare transaction costs in CI](docs/quantum.md#compare-a-change-in-ci) · [Check a Vector swap](docs/vector.md) · [Build the SDK from source](docs/README.md#build-the-sdk-from-source)

## What you can build

| Build | What your app can check | Start here |
| --- | --- | --- |
| SOL checkout on mainnet | Compare the payment with your order before signing, then verify the recipient and amount that settled. | [Checkout guide](docs/mainnet-payments.md) · [Server example](examples/solana/payment-checkout.mjs) |
| USDC checkout | Check a native USDC transfer before signing, then verify the exact amount received. | [Wallet integration](docs/usdc-guard.md) · [Settlement](docs/usdc-settlement.md) · [Recovery](docs/usdc-recovery.md) |
| Merchant orders | Reserve one signing attempt and recover a timed-out checkout without asking the customer to pay twice. | [SQLite](docs/order-store.md) · [PostgreSQL](docs/postgres-store.md) · [Merchant handlers](examples/solana/merchant) |
| Two-provider settlement | Hold credit until a second RPC agrees on the signed payment, slot, fee and balance changes. | [Configure a second reader](docs/settlement-witness.md) |
| Wallet approval screen | Stop before asking for approval if the transaction bytes changed after review. | [React hook](docs/react.md) · [Wallet Standard](docs/capsule-wallet.md) |
| PQPay receipts | Match a PQ402 receipt to a signed Solana Edgenet transfer and replay its reported balances. Inspect a live mainnet quote without paying. | [Run the PQPay checks](examples/pqpay/README.md) |
| Agent payment controls | Require a trusted recipient and spending limit even when an agent prepares the payment. | [Agent example with simulated consent](docs/agent-guard.md) |
| Mainnet monitoring | Catch changes to mint roles, multisig members and program code at any recorded slot, even if the latest slot looks normal. | [Pin a baseline](docs/authority-lock.md) · [Replay saved checks](scripts/authority-replay) |
| Release approvals | Require ML-DSA-65 signatures from designated reviewers before accepting new program or mint permissions. | [Signer policy](docs/authority-approval.md) · [Enforce in CI](docs/authority-checks.md) |
| Payment recovery | Match a saved review and wallet signature to a finalized mainnet payment. | [Verification CLI](docs/mainnet-payments.md#verify-a-wallet-payment-from-the-terminal) |
| Solana Quantum Readiness Challenges | [10/10 passed on devnet](https://solana.com/quantum/readiness-challenges/u/Qavvi). Replay Falcon-512, ML-DSA-44 and SLH-DSA signature checks. | [Build the verifiers](examples/quantum-readiness/verifiers/README.md) |
| One-time vault and Q-Day Audit | Verify a single payout, reconstruct a deployed program and check who can mint tokens or change its code. | [Replay the devnet records](examples/quantum-readiness/README.md) |
| Post-quantum compute | Measure CU, verify signatures and catch regressions for Vector v1 and native ML-DSA-44 transactions. | [Set a compute budget](docs/quantum.md) |
| Vector authorization | Check a signed swap and trace a Squads vault across a key rotation using captured prior state. | [Verify account history](docs/vector.md) |
| Vector settlement | Check the swap output, token balances and payer debit against a recorded or live Solana devnet RPC response. | [Inspect swap settlement](docs/vector-settlement.md) |
| Validator location (draft SIMD-0674) | Check coordinates, inspect UpdateLocation bytes and compare straight-line distances locally. | [Browser checker](https://qavvi.xyz/validator-location) · [CLI](docs/validator-location.md) · [Distance comparison](docs/validator-location-ordering.md) |
| Signer migration in CI | Check the SOL sender and fee sponsor separately. Estimate whether the transaction still fits after migration. | [Sender check](docs/readiness.md#check-the-sol-sender-separately) · [Readiness CLI](docs/readiness.md) · [GitHub Action](docs/readiness.md#check-a-transaction-in-github-actions) |

Repository examples cover [GitHub Actions](examples/solana/authority-watch), [USDC authorities](examples/solana/usdc-authorities), [account comparisons](examples/solana/authority-watch/corroborate.md), [payment comparisons](examples/solana/merchant/corroborate.md) and [merchant batch audits](examples/solana/merchant/audit.md).

## $QAVVI token

Official mint address (CA) on Solana mainnet

```text
F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump
```

[Solana Explorer](https://explorer.solana.com/address/F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump) · [Pump.fun](https://pump.fun/coin/F1GWmp725bKSEuMkc2sqiMyrzR3WqdbsGsmYoR1mpump) · [Holder benefits](https://qavvi.xyz/network#product-roadmap)

Qavvi plans to distribute the first SOL airdrop to eligible $QAVVI holders on **January 1, 2027**. The two airdrops share 40% of verified creator fees. See the [rewards dashboard](https://qavvi.xyz/dashboard#rewards) for eligibility updates and confirmed payouts.

## Add Capsules to a React app

[Start with the React guide](docs/react.md) or [run the TypeScript example](examples/react). Check a sample payment in verified hardware without a wallet. The `usePaymentReview` hook keeps the signing step separate.

For server integrations, create a project in the [developer console](https://qavvi.xyz/console). Set `QAVVI_API_KEY` on your server and [run a review](docs/react.md#optional-project-usage-in-nodejs). The console shows seven days of request counts, errors and average latency. Keep the key out of browser code.

## How a Capsule protects a SOL payment

![The app encrypts the transfer locally, the Intel TDX worker reviews it, and the user approves it in their wallet.](assets/capsule-flow.jpg)

1. **[Encrypt locally](docs/sealed-protocol.md).** The SDK verifies the worker’s hardware report, software measurements and one-time encryption key. It then encrypts the unsigned transfer and your rules for that worker.
2. **[Review in sealed hardware](docs/capsule-tdx.md).** Intel TDX isolates the reviewer from the host operating system. The reviewer opens the Capsule, checks the recipient and amount, and signs the review with ML-DSA-65.
3. **Sign in your wallet.** The SDK verifies the review against the exact transaction bytes. After you approve, your wallet signs the mainnet transfer with Ed25519.

The SOL checkout accepts one v0 System Program transfer between ordinary wallets. The separate [USDC checkout](docs/usdc-guard.md) requires existing associated token accounts for both wallets. Neither flow accepts swaps, extra instructions or address lookup tables. Fee checks and simulation expose transaction details to your RPC provider. Settlement is public.

Your server can [match the finalized payment to the review and your order](docs/mainnet-payments.md#4-verify-and-credit-the-order-once). This flow relies on the RPC provider for finalized status.

[Open Qavvi Wallet](https://wallet.qavvi.xyz/) · [Check a payment](https://wallet.qavvi.xyz/#payment) · [Verify in the terminal](docs/mainnet-payments.md#verify-a-wallet-payment-from-the-terminal) · [Wallet guide](docs/wallet.md) · [How attestation works](docs/capsule-tdx.md#what-the-proof-covers)

## Plan for larger signatures

[Solana is developing native post-quantum signing](https://solana.com/upgrades/post-quantum-transaction-signing). Each ML-DSA-44 signer takes 3,734 bytes in the v2 format. Adding a separate fee payer can change whether a payment fits.

Export a complete signed transaction as `signed.bin`. This offline check verifies its signatures and requires at least 256 bytes of headroom in the estimated v2 layout. The estimate covers size only.

```sh
npx --no-install qavvi-readiness signed.bin --min-free 256
```

[Add the size check to CI](docs/readiness.md#check-a-transaction-in-github-actions) · [See the latest CI runs](https://github.com/qavvi/qavvi-agent-kit/actions/workflows/solana-readiness.yml) · [Replay 36 transactions in JavaScript and Rust](tests/interop/solana-kit)

## Consensus research

The SDK can [verify block votes](docs/consensus.md) and [check transaction inclusion and balance changes](docs/finality-settlement.md) against synthetic evidence for draft SIMD-0772. This work is separate from mainnet checkout, which uses RPC for finalized status. [Explore the research guides](docs/README.md#solana-block-finality).

## Qavvi Capsules for Solana

A wallet can block a payment to a different recipient or a swap with a lower minimum return, even when both versions fit the spending limit. Capsules bind each encrypted review to the exact Solana message. The wallet checks the final bytes, current accounts and consent before signing. The wallet adapter returns signed bytes.

The broader SDK supports a single native SOL transfer, classic SPL `TransferChecked` or direct Raydium CPMM exact-input swap. For merchant checkout use the dedicated [SOL](docs/mainnet-payments.md) or [USDC](docs/usdc-guard.md) payment API.

[Run an encrypted review in the Developer Console](https://qavvi.xyz/console?mode=review) to inspect the worker fingerprint and save a signed proof. The [verification guide](docs/tdx/README.md) explains how to check the signature and the Intel quote independently.

[Deploy a wallet-policy TDX worker](docs/capsule-dstack-enrollment.md) to check different policies without sharing transaction details with the relay. The app verifies a fresh Intel quote against the approved release and pinned worker key before sending the encrypted message and limits. A failed check stops the review. Broadcast transactions remain public.

[Try a hosted software review](docs/solana-capsules.md#hosted-review) with the SDK. Your wallet supplies the limits. A pinned software worker reads the encrypted request and returns signed evidence. The wallet rechecks the final message. No wallet connection or funds are needed for the example.

[Check a proposed payment from an agent](docs/agent-guard.md) · [Deploy a review worker](docs/capsule-tdx-worker.md)

[Check a transaction](https://qavvi.xyz/capsule-check) · [Wallet Standard](docs/capsule-wallet.md) · [Read the browser integration guide](https://qavvi.xyz/docs?topic=solana) · [Integrate a wallet](docs/solana-capsules.md) · [Run the local example](examples/solana/demo.mjs)

**Try a local swap review.** Run this command in the project where you installed `@qavvi/capsules`.

```sh
npx --no-install qavvi-capsule-example my-swap
```

The example creates a fresh local worker and writes two test messages to a new folder. Run the two commands it prints. The original keeps a 25 USDC minimum. The second drops it to 20 USDC and fails verification. No RPC, wallet, hardware or funds required.

[Encrypt a review](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-check.md#encrypt-a-review) · [Set a fee cap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md) · [Verify a mainnet payment](docs/mainnet-payments.md#verify-a-wallet-payment-from-the-terminal)

The full Agent Kit exports the same API at `qavvi-agent-kit/solana`. After installing dependencies, run `npm run capsules:demo` for SOL and `npm run capsules:tokens` for [SPL and swaps](examples/solana/tokens.mjs).

## Choose an inference route

[Use hybrid TLS with a confidential GLM worker](docs/near-direct.md) from Node or an OpenAI-compatible desktop app. Run `node examples/near-direct.mjs` on Node 24.22.1 to verify the connection without a prompt or key. For inference, use a NEAR Cloud key on your device. Hybrid X25519 and ML-KEM-768 key exchange protects traffic from the local Node process to the attested endpoint. Your app, the local process and the worker handle plaintext. Hardware authentication and provider signatures remain classical.

[Run a dedicated inference worker](deploy/inference-tdx/README.md) for Qwen3 0.6B inside Intel TDX. Each request gets a fresh, attested hybrid key. The worker signs a [verifiable receipt](docs/verify-inference.md) covering the encrypted request and reply. This deployment is separate from the Solana SDK and requires its own hardware enrollment.

[Call confidential AI directly from a Node app](docs/confidential-client.md) with the full Agent Kit. On Node.js 24.22.1 or later, verify the selected worker without sending a prompt.

```js
import { createConfidentialClient } from "qavvi-agent-kit/confidential"

const client = createConfidentialClient({
  model: "Qwen/Qwen3.6-35B-A3B-FP8",
  maxCalls: 1
})
await client.verify()
```

For hosted chat, create a client with [a per-user wallet session callback](docs/confidential-client.md#send-a-prompt-and-save-evidence) before calling `client.chat({ messages })`. Every chat checks hardware again. This route uses classical encryption and Qavvi's shared inference allowance.

- [Chat in Moss](https://chat.qavvi.xyz/) as a guest or sign in with a Solana wallet. By default, Moss checks the remote GPU and encrypts your message for the worker running the model.
- [Run a private worker](docs/private-worker.md) on a machine you trust. Each request uses a fresh hybrid ML-KEM-768 and X25519 key. The worker signs the receipt with ML-DSA-65. [Connect an OpenAI-compatible app](docs/private-worker.md#connect-an-openai-compatible-app), [pair in your browser](https://qavvi.xyz/direct) or call the worker from a script. You control the model host and verify its identity.

## Connect a local app to confidential AI

Use the local relay to check a worker or connect local tools to an OpenAI-compatible app. Its local bearer key only authorizes loopback access. The CLI cannot sign in to Moss. Hosted chat requires an eligible wallet session in [Moss](https://chat.qavvi.xyz/) or an [authenticated Node app](docs/confidential-client.md).

From a trusted checkout with Node.js 24.22.1 or later, run

```sh
npm ci --ignore-scripts
npm run private:verify -- Qwen/Qwen3.6-35B-A3B-FP8 &&
npm run private:serve -- --model Qwen/Qwen3.6-35B-A3B-FP8 --limit 10
```

This configuration accepts one model and up to ten attempts per relay process. Other model IDs are rejected locally. A failed check can consume an attempt. [Choose a different model and limit](https://qavvi.xyz/developers), or omit both flags to allow every supported confidential model.

Use `http://127.0.0.1:4107/v1` in a trusted local client. Read its local API key from `~/.qavvi/relay.key` on macOS or Linux. Keep this key on the device. The verification command checks live hardware evidence without sending a prompt. The local app and relay handle plaintext, and inference happens on a remote attested worker.

[Configure a client, inspect a receipt and understand limits](docs/private-relay.md)

## Review requests to external providers

Use the [local gateway](docs/local-gateway.md) to inspect and approve exactly what a compatible app sends to OpenAI, Anthropic or Gemini. The gateway masks recognized details on your device and signs a local record of the exchange. This path uses your own provider credentials. The provider can read the approved request and may charge for it.

## Search files and transcribe voice notes offline

The Agent Kit relay runs search and transcription on your CPU without a provider account. Install each tool and download its model separately.

| Task | Setup | Start after setup |
| --- | --- | --- |
| Find relevant passages and create embeddings | [MiniLM](docs/local-search.md) | `npm run private:serve -- --local-only` |
| Transcribe a short English WAV recording | [Whisper](docs/local-speech.md) | `npm run private:speech` |
| Use both with hosted chat disabled | Install both packages above | `npm run private:serve -- --local-only --with-speech` |

## Build and check an agent

Choose a preset in [Agent Studio](https://qavvi.xyz/studio) or create your own. The [Visual Guide](https://qavvi.xyz/studio?preset=visual-guide) supports a single reviewed image. The local relay's chat endpoint accepts text. Export the settings from Studio and obtain the signing key fingerprint separately to [check the file and test a sample answer offline](docs/studio.md). Shared agent settings are readable. Keep private information out of them.

[Use your signed agent as a model in a desktop app](docs/private-relay.md#serve-a-signed-studio-agent). The relay checks the trusted fingerprint, pins the instructions and GPU model, and can withhold replies that fail the agent’s word and phrase checks.

[Schedule a signed agent](docs/schedule.md) to run up to 12 reviewed prompts on your computer. Approve the masked plan once. The local runner saves a receipt for each verified reply and skips automatic retries. Your computer must be running at execution time.

## Verify a confidential GPU reply

[Open confidential chat](https://qavvi.xyz/chat?route=confidential) or run a [shared task](https://qavvi.xyz/tasks) on a confidential GPU. Download the GPU receipt from the answer. From a trusted checkout with Node.js 24.22.1 or later, run the verifier.

```sh
npm ci --ignore-scripts
node cli/verify-gpu-receipt.mjs qavvi-gpu-receipt.json
```

The [verifier](docs/gpu-receipts.md) checks the GLM or Qwen worker signature over the model ID and encrypted request and response hashes and validates the public hardware reports. Your prompt and reply stay out of the receipt. Full verification contacts evidence services. With `--offline`, the verifier checks only the signature against the supplied key.

## Verify a team proof offline

Save the signing key fingerprint separately when you seal a team run. If someone sends you a proof, get the fingerprint over a separate trusted channel. Replace `HEX` with those 64 characters.

```sh
node cli/verify-team-proof.mjs --fingerprint HEX qavvi-team-proof.json
```

The [team verifier](docs/team-proofs.md) checks the ML-DSA-65 seal and each GPU receipt signature. Check the reported step count for partial runs. Add `--hardware` to verify worker evidence online. The file cannot authenticate a plaintext transcript.

## Sealed inference

Use the Qavvi Security Protocol (QSP) to run a model request with a pinned worker key and a signed receipt. The client encrypts the request using hybrid ML-KEM-768 and X25519, then authenticates the encrypted reply using ML-DSA-65. The hosted worker and downstream model provider can read the submitted message. Redact sensitive details before sending.

[Test a request](https://qavvi.xyz/protect) · [Verify a signed receipt](https://qavvi.xyz/verify) · [Try the CLI and JavaScript client](docs/sealed-client.md) · [Protocol and limits](docs/sealed-protocol.md)

### Check private inference for $0

Moss uses conventional encryption to the verified GPU. The browser's post-quantum signature covers a local record of the exchange. For hybrid post-quantum encryption to a model you control, [pair your own worker](docs/private-worker.md).

From a current checkout, [check which NEAR models advertise post-quantum keys](docs/check-near-pq.md) or [verify a separate hybrid TLS connection to GLM](docs/near-direct.md). Neither check sends a prompt or needs an API key.

[Run the offline privacy checks](docs/private-inference.md) to see which details a model would receive, test an altered request and verify a signed receipt. After installing dependencies, run `npm run verify:privacy`. The tests use synthetic text and a temporary local worker. They require no account, wallet or inference calls.

The [local minimizer](shared/private-mask.js) can miss sensitive text. Review the outgoing messages. Claude, GPT and Gemini routes marked `qavvi-zdr` request a zero data retention policy. The Qavvi worker, gateway and provider can read the submitted text. A receipt authenticates the worker's statement about the encrypted exchange. It cannot prove deletion or model execution.

[Review the browser client](src/sealed/client.js) · [Compare source hashes](docs/private-inference.sha256) · [Check an existing receipt](docs/private-inference.md#verify-a-downloaded-sealed-receipt)

## How tool calls work

[Tool reference](docs/mcp-tools-reference.md)

1. **Discover.** Search Qavvi and inspect a service's supported connection and inputs.
2. **Prepare and review.** Inspect the exact input, destination, listed price, and publisher-signature status without calling the provider.
3. **Approve and execute.** The kit consumes the plan once, and the gateway checks that the reviewed request and configuration still match. Payments require separate authorization.

The kit returns an x402 payment challenge when payment is required. Payment authorization stays with your application or wallet; the kit does not automatically pay or retry a paid request. A catalogue listing does not necessarily mean a service can be called through Qavvi.

## Connect your agent

The core CLI requires **Node.js 22 or newer**. Use **Node.js 24.22.1 or newer** for the confidential relay and hardware verification. Install from this repository.

```sh
git clone https://github.com/qavvi/qavvi-agent-kit.git
cd qavvi-agent-kit
npm ci
```

Add the local bridge to an MCP client that supports `mcpServers`:

```json
{
  "mcpServers": {
    "qavvi": {
      "command": "node",
      "args": ["/absolute/path/qavvi-agent-kit/bin/qavvi.mjs", "mcp"]
    }
  }
}
```

Replace the path with your checkout location, then reconnect your client. Start with:

> Prepare a GitHub project research request for qavvi/qavvi-agent-kit. Show me where the input will go and its cost. Wait for my approval before executing.

[Client setup, including Codex](docs/client-setup/README.md)

### Prefer the CLI?

```sh
node bin/qavvi.mjs search research
node bin/qavvi.mjs quote SERVICE_ID
node bin/qavvi.mjs prepare SERVICE_ID input.json --out review.json
# Read review.json before approving.
node bin/qavvi.mjs call SERVICE_ID input.json --review-file review.json --approve
```

[Runnable discovery and quote examples](examples/README.md)

## Tools for your local MCP bridge

| Tool | What your agent can do |
| --- | --- |
| `quote_mainnet_swap` | Estimate WSOL to USDC from one small mainnet pool without a wallet |
| `quote_devnet_swap` | Estimate a WSOL/USDC trade in either direction on devnet |
| `verify_guarded_purchase` | [Compare a saved order with reported balance changes](docs/launch-guard.md#let-an-agent-check-a-purchase) or [require the exact report you reviewed](docs/mcp-tools-reference.md#pin-a-launch-guard-balance-report) |
| `verify_guarded_purchase_snapshot` | [Check the lock through the buyer’s deadline](docs/launch-guard.md#check-a-pinned-lock-with-an-agent) against a local snapshot approved by the operator |
| `verify_transaction_readiness` | [Check a signed transaction offline](docs/mcp-tools-reference.md#check-a-signed-transaction-offline) against an approved file digest and fee payer. Optionally [compare two SOL records](docs/mcp-tools-reference.md#compare-two-reports-of-a-sol-transfer), [match the exact signed bytes](docs/mcp-tools-reference.md#match-the-reviewed-signed-binary), [check the SOL order and fee](docs/mcp-tools-reference.md#check-a-reported-fee-against-a-limit), [check the reported transfer slot](docs/mcp-tools-reference.md#check-the-reported-transfer-slot) or [limit reported compute units](docs/mcp-tools-reference.md#limit-reported-compute-units) |
| `verify_edgenet_migration` | [Check that the funded address signed a later ML-DSA-44 payment](docs/mcp-tools-reference.md#check-an-edgenet-migration-offline) using [one SDK export for MCP and CI](docs/migration.md#export-a-migration-for-review) |
| `replay_public_payment` | [Replay a saved SOL payment](docs/mcp-tools-reference.md#replay-a-saved-sol-payment), [compare two records](docs/mcp-tools-reference.md#require-agreement-with-a-second-record) or [check an order](docs/mcp-tools-reference.md#check-the-payment-against-your-order) offline |
| `verify_public_payment_audit` | [Verify a hardware audit offline](docs/mcp-tools-reference.md#verify-a-hardware-audit-offline) for a completed SOL transfer |
| `search_services` | Find services in the Qavvi catalogue |
| `inspect_service` | Review a service's details before using it |
| `quote_service` | Request pricing and payment requirements |
| `prepare_service_call` | Validate input and prepare a short-lived request for review |
| `execute_service_call` | Execute an approved plan once after rechecking its quote |
| `cancel_service_call` | Revoke a pending approval at the gateway |

For Launch Guard, [keep snapshot approvals fixed across restarts](docs/mcp-tools-reference.md#pin-a-launch-guard-snapshot-manifest) by storing the manifest digest outside the evidence folder. This prevents a replacement snapshot from changing the reported lock deadline without a new approval. In this checkout you can also [require a matching block time](docs/mcp-tools-reference.md#require-a-reported-block-time) before accepting a lock report.

The CLI also supports provider configuration publishing and updates, plus local **ML-DSA-65 manifest signing and verification**. These are separate from the MCP tools.

Use the [reviewed-call workflow](docs/reviewed-calls.md) to validate and approve requests before execution. It is available through MCP and the JavaScript API.

For SOL invoices, [set an accepted range of transfer slots](docs/mcp-tools-reference.md#check-an-invoice-slot-window) in the local bridge or [check the same bounds in the SDK and CLI](examples/solana/public-payment/README.md#check-an-invoice-slot-window) from this checkout. Payment replay and hardware audit checks can then reject a matching transfer that falls outside the invoice period.

## Boundaries you can inspect

- **Bound requests.** The gateway requires a signed, single-use review token for the exact request, backed by a shared database. Reused or cancelled reviews are rejected across processes. The local bridge exposes no direct-call bypass. Keep your MCP client’s tool approval enabled; an approval flag alone does not prove human consent.
- **Explicit payments.** No automatic wallet signing, spending, or paid retries. The CLI and JavaScript client can submit an externally signed payment and a separate wallet authorization for the exact reviewed request.
- **Separate infrastructure.** The registry, hosted gateway, database, and treasury belong to the website project. This kit never receives the platform treasury key.
- **Untrusted results.** Provider responses should be treated as external data, not instructions.
- **Scoped signatures.** Manifest signatures verify service configuration integrity. They do not make wallets or network traffic quantum-safe.

Read the [threat model](THREAT_MODEL.md), [access and pricing guide](docs/access-and-pricing.md), and [security policy](SECURITY.md).

## Inside the repository

| Directory | Purpose |
| --- | --- |
| [`src/`](src/) | Gateway client and local stdio MCP server |
| [`shared/`](shared/) | Local minimizer, route definitions and sealed protocol |
| [`review/`](review/) | Confidential GPU client source for inspection |
| [`bin/`](bin/) | CLI and local manifest signing |
| [`docs/`](docs/) | Architecture, tools, access, and client setup |
| [`examples/`](examples/) | Read-only discovery and quote examples |
| [`plugins/`](plugins/) | Client configuration templates |
| [`tests/`](tests/) | Transport and MCP integration checks |
| [`assets/`](assets/) | Qavvi banner and architecture graphics |
| [`.github/workflows/`](.github/workflows/) | Automated validation |

The application lives in a separate repository. The private inference checks run from this checkout alone.

## Development

```sh
npm ci
npm run check
npm test
```

See [contributing](CONTRIBUTING.md) and the [changelog](CHANGELOG.md).

This repository starts from Qavvi's CLI at website commit `e9a244bde13f5c17143507aab0200f77c7ac511f`. The complete earlier project history remains in the website repository. No Oak source code is included.

---

<p align="center"><strong>Build with Qavvi.</strong><br /><a href="https://qavvi.xyz">qavvi.xyz</a> · <a href="https://x.com/qavvixyz">X</a> · <a href="mailto:hello@qavvi.xyz">Contact</a></p>

## Post-quantum protected services

Agent kit 0.5 adds an explicit protected client for participating providers: persistent trusted keys, dual-signed rotation, revocation checks, ML-DSA-65 request/response signatures and downloadable proof bundles. It does not upgrade wallet or blockchain cryptography.

Read the [protocol and setup guide](docs/post-quantum-protocol.md), [external review scope and current status](docs/security-review.md), and [provider example](examples/04-protected-provider/server.mjs). Run `node bin/qavvi-pq.mjs` for key management, protected execution and offline verification commands. Confirm provider and gateway fingerprints independently before pinning them.
