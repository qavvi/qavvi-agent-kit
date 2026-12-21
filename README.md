<p align="center">
  <a href="https://qavvi.xyz/developers"><img src="assets/qavvi-capsules.png" alt="Qavvi. Post-quantum infrastructure for Solana." width="1200" /></a>
</p>

<h1 align="center">Qavvi Agent Kit</h1>
<p align="center"><strong>Post-quantum infrastructure for Solana</strong></p>
<p align="center">Use Qavvi Capsules to build a SOL checkout with encrypted reviews on mainnet.<br />Test native post-quantum signing and fee payment on Edgenet with the same SDK.</p>

<p align="center">
  <a href="https://github.com/qavvi/qavvi-agent-kit/actions/workflows/ci.yml"><img src="https://github.com/qavvi/qavvi-agent-kit/actions/workflows/ci.yml/badge.svg" alt="Validate agent kit" /></a>
  <a href="https://www.npmjs.com/package/@qavvi/capsules"><img src="https://img.shields.io/npm/v/@qavvi/capsules?style=flat-square&amp;labelColor=243321&amp;color=d9ff80" alt="@qavvi/capsules on npm" /></a>
  <a href="docs/sealed-protocol.md"><img src="https://img.shields.io/badge/Encryption-ML--KEM--768_%2B_X25519-d9ff80?style=flat-square&amp;labelColor=243321" alt="Encryption key exchange with ML-KEM-768 and X25519" /></a>
  <a href="docs/mainnet-payments.md"><img src="https://img.shields.io/badge/Review-ML--DSA--65-d9ff80?style=flat-square&amp;labelColor=243321" alt="Review signatures with ML-DSA-65" /></a>
  <a href="docs/capsule-tdx.md"><img src="https://img.shields.io/badge/Hardware-Intel_TDX-d9ff80?style=flat-square&amp;labelColor=243321" alt="Intel TDX hardware attestation" /></a>
</p>

<p align="center">
  <a href="docs/solana-capsules.md">Capsules SDK</a> ·
  <a href="docs/mainnet-payments.md">Payment guide</a> ·
  <a href="docs/readiness.md">Migration tests</a> ·
  <a href="docs/private-relay.md">Confidential AI</a> ·
  <a href="docs/client-setup/README.md">Agent setup</a> ·
  <a href="docs/README.md">All docs</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="LICENSE">MIT License</a>
</p>

## Try a Capsule

Install [`@qavvi/capsules` from npm](https://www.npmjs.com/package/@qavvi/capsules) in a new project with Node.js 24.22.1 or later on macOS or Linux.

```sh
npm install @qavvi/capsules
npx --no-install qavvi-check-payment
```

This runs a live encrypted review with example accounts and a fresh mainnet blockhash. The SDK verifies the Intel TDX worker and its ML-DSA-65 signature on the review. No wallet, transaction signature or funds required.

[Try a review in your browser](https://qavvi.xyz/#capsules) · [Verify a downloaded proof](docs/tdx/README.md#verify-a-proof-from-the-homepage) · [Verify an SDK archive](docs/solana-capsules.md#verify-an-sdk-archive)

For the MCP bridge, confidential AI tools and repository examples, [install the full Agent Kit from GitHub](docs/README.md#install-the-agent-kit).

## What you can build

| Build | What your app can check | Start here |
| --- | --- | --- |
| SOL checkout on mainnet | Compare the payment with your order before signing, then verify the recipient and amount that settled. | [Checkout guide](docs/mainnet-payments.md) · [Server example](examples/solana/payment-checkout.mjs) |
| Wallet approval screen | Stop before asking for approval if the transaction bytes changed after review. | [React hook](docs/react.md) · [Wallet Standard](docs/capsule-wallet.md) |
| Agent payment controls | Require a trusted recipient and spending limit even when an agent prepares the payment. | [Agent example with simulated consent](docs/agent-guard.md) |
| Migration tests in CI | Estimate whether your transactions still fit with post-quantum signers and flag regressions. | [Readiness CLI](docs/readiness.md) · [Benchmark](docs/benchmark.md) |
| Post-quantum test wallet | Review a v2 transfer, then sign and pay the fee with ML-DSA-44 on Edgenet. | [Edgenet review](docs/edgenet-review.md) · [Test payment](docs/edgenet.md) |

## Add Capsules to a React app

[Start with the React guide](docs/react.md) or [run the TypeScript example](examples/react). Check a sample payment in verified hardware without a wallet. The `usePaymentReview` hook keeps the signing step separate.

For server integrations, create a project in the [developer console](https://qavvi.xyz/console). Set `QAVVI_API_KEY` on your server and [run a review](docs/react.md#optional-project-usage-in-nodejs). The console shows seven days of request counts, errors and average latency. Keep the key out of browser code.

## How a Capsule protects a SOL payment

![The app encrypts the transfer locally, the Intel TDX worker reviews it, and the user approves it in their wallet.](assets/capsule-review.svg)

1. **Encrypt locally.** The SDK verifies the worker’s hardware report, software measurements and one-time encryption key. It then encrypts the unsigned transfer and your rules for that worker.
2. **Review in Intel TDX.** The worker opens the Capsule inside the protected environment, checks the recipient and amount, and signs the review with ML-DSA-65.
3. **Sign in your wallet.** The SDK verifies the review against the exact transaction bytes. After you approve, your wallet signs the mainnet transfer with Ed25519.

The mainnet checkout accepts one v0 System Program SOL transfer between ordinary wallets. It excludes tokens, swaps, extra instructions and address lookup tables. Fee checks and simulation expose transaction details to your RPC provider. Settlement is public.

Your server can [match the finalized payment to the review and your order](docs/mainnet-payments.md#4-verify-and-credit-the-order-once). This flow relies on the RPC provider for finalized status.

[Open Qavvi Wallet](https://wallet.qavvi.xyz/) · [Check a payment](https://wallet.qavvi.xyz/#payment) · [Verify in the terminal](docs/mainnet-payments.md#verify-a-wallet-payment-from-the-terminal) · [Wallet guide](docs/wallet.md) · [How attestation works](docs/capsule-tdx.md#what-the-proof-covers)

## Test your Solana transactions

[Solana is developing native post-quantum signing](https://solana.com/upgrades/post-quantum-transaction-signing). Each ML-DSA-44 signer takes 3,734 bytes in the v2 format. Adding a separate fee payer can change whether a payment fits.

Export a complete signed transaction as `signed.bin`. This offline check verifies its signatures and requires at least 256 bytes of headroom in the estimated v2 layout. The estimate covers size only. Test execution separately on Edgenet.

```sh
npx --no-install qavvi-readiness signed.bin --min-free 256
```

[Check a transaction in your browser](https://qavvi.xyz/readiness) · [Simulate on Edgenet or replay a SOL transfer locally](docs/readiness.md)

## Verify a native post-quantum payment on Edgenet

On Solana Edgenet, one **ML-DSA-44** signer sent **0.001 test SOL** and paid the **5,000 lamport fee** at slot **555506**. A separate Ed25519 transfer funded the account at slot 555480. Both transactions are available as [signed bytes and RPC records](examples/solana/edgenet-ml-dsa-transfer.json).

Use the installed SDK to verify both signatures and the recorded balance changes offline. Add `--settlement` to query Edgenet while the records remain available. No wallet is required.

```sh
npx --no-install qavvi-verify-edgenet
```

Two test accounts also [exchanged test SOL for a test token](docs/edgenet-swap.md) at slot **607920**. Both accounts signed with ML-DSA-44. Check the recorded swap with `npx --no-install qavvi-verify-edgenet-swap` or add `--settlement` to check Edgenet. Qavvi controlled both sides of this direct exchange.

[Verify the payment](docs/edgenet.md) · [Review in Intel TDX](docs/edgenet-review.md) · [Migrate test SOL](docs/migration.md) · [Inspect typed signers](docs/typed-signers.md)

## Post-Quantum Benchmark

[Explore 32 paired transfers on Solana Edgenet](https://qavvi.xyz/benchmark). Check the signatures and recorded balances, compare timing distributions, and measure how much space a second signer needs. [Download the raw evidence](benchmarks/edgenet-001.json) or [reproduce the run](docs/benchmark.md).

## Check consensus without an RPC

[Test the draft SIMD-0772 rules](https://qavvi.xyz/consensus) on a synthetic network. Capsules checks the transfer signature, follows parent commitments and verifies inclusion in the block. The [offline CLI](docs/consensus.md) cross-checks the certificate with two independent implementations. The demo makes no claim about live Solana finality. Checking another network requires authenticated epoch data, validator votes and an inclusion proof.

```sh
npx --no-install qavvi-verify-consensus --demo
```

## Verify a transfer inside a block

```sh
npx --no-install qavvi-verify-settlement --demo
```

[Follow a 0.01 SOL transfer from block votes to account balances](docs/finality-settlement.md). Capsules checks the exact signed transaction against the block ID and verifies the fee and recipient credit against a separately signed replay record. The demo uses synthetic validator votes and a local LiteSVM transfer. You can run the transfer again with the optional VM. Live deployment requires authenticated network records and replay evidence.

## Check post-quantum block finality

[Replay the SIMD-0772 draft](docs/finality.md) with synthetic validator votes. The verifier checks ML-DSA-44 signatures and both epoch stake thresholds. Watch it hold slot 1250 until a missing earlier proof arrives.

```sh
npx --no-install qavvi-verify-finality --demo
npx --no-install qavvi-observe-finality --demo
npx --no-install qavvi-serve-finality --demo
```

The second command [resumes a saved capture](docs/finality.md#capture-votes-and-resume-after-a-restart), rechecks five votes and waits for the last vote from epoch 11. In this checkout, use `npm run capsules:observe-finality -- --demo`. A block proof requires separately authenticated epoch records. This example verifies no live network activation or transaction inclusion.

The third command starts a temporary [local proof service](docs/finality.md#run-a-local-proof-service). It recovers votes from SQLite and lets a separate client check a block against its own trusted records. Use Node.js on macOS or Linux.

## Verify a post-quantum Solana swap

Use the [full Agent Kit checkout](docs/README.md#install-the-agent-kit) for these devnet and local experiments.

**Check the Qavvi pilot.** Run `npm run vault -- status` to read the candidate address, rent estimates and a Raydium quote. [The pilot guide](docs/vault-operator.md) distinguishes the compiled VM test from a finalized mainnet transaction. This command never signs or spends.

**Rehearse with mainnet prices.** Run `npm run capsules:pilot` to read a small Raydium pool, check known program addresses and test a local ML-DSA-44 approval with disposable keys. Add `-- --offline` to verify the [vault experiment](docs/mainnet-pilot.md) against a frozen pool snapshot. Neither command submits a transaction.

A Vector account authorized a Raydium devnet swap with **ML-DSA-44**. An Ed25519 wallet paid the network fee. Run `npm run capsules:verify-pq` offline from the installed checkout to verify both signatures and test a changed minimum. Append `-- --settlement` to check finalized balances on devnet. No wallet is needed for verification.

**Did the wallet sign the swap the hardware reviewed?** [Match a private Capsule to a signed swap](docs/match-swap.md) using your app's saved record. For a fresh hardware check of the historical transaction, run `npm run capsules:match -- --recheck-published --settlement`. The result includes the worker fingerprint, Intel TDX measurements and finalized slot.

[View the swap](https://explorer.solana.com/tx/5LsZ8yMzYQd2ATvfKGVyVejU62CWp8YCAcYhHKLeiZcbh2Wy2hMy5ja1UkBjA4jgC8y7U878nAUpuLKDgXUmtkQf?cluster=devnet) · [Integrate the SDK](docs/pq-swaps.md) · [Run Capsule benchmarks](https://qavvi.xyz/developers?mode=benchmarks) · [Test SIMD-0759 offline](docs/typed-signers.md)

## Qavvi Capsules for Solana

[Swap test tokens in Moss](https://qavvi.xyz/chat#swap) or [integrate a verified devnet swap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-swaps.md). The hardware review is encrypted. Simulation sends transaction details to the RPC, and settlement is public.

A wallet can block a payment to a different recipient or a swap with a lower minimum return, even when both versions fit the spending limit. Capsules bind each encrypted review to the exact Solana message. The wallet checks the final bytes, current accounts and consent before signing. The wallet adapter returns signed bytes. Moss can submit a reviewed devnet swap after explicit wallet approval.

The broader SDK supports a single native SOL transfer, classic SPL `TransferChecked` or direct Raydium CPMM exact-input swap. The [mainnet checkout](docs/mainnet-payments.md) accepts SOL transfers only.

**Watch a swap privately.** [Open the price watch in Moss](https://qavvi.xyz/chat#watch) or run `npm run capsules:watch -- WSOL-USDC 500000 1 --seconds 90` from the installed kit. The [CLI](docs/watch-swap.md) uses a test address. It reads public pool reserves, checks your target locally, then requests an encrypted, hardware-verified review on a match. It never connects to a wallet or submits a swap.

**Try a hardware review.** [Open Moss](https://qavvi.xyz/chat#transaction) or run `npm run capsules:probe` from an installed checkout. The [probe](examples/solana/hardware.mjs) verifies a fresh Intel quote against the key and measurements shipped here. It changes the amount by one lamport to test the signed review. No wallet or funds required. [Inspect the release and devnet test](docs/tdx/README.md).

[Deploy a wallet-policy TDX worker](docs/capsule-dstack-enrollment.md) to check different policies without sharing transaction details with the relay. The app verifies a fresh Intel quote against the approved release and pinned worker key before sending the encrypted message and limits. A failed check stops the review. Broadcast transactions remain public.

[Try a hosted software review](docs/solana-capsules.md#hosted-review) with the SDK. Your wallet supplies the limits. A pinned software worker reads the encrypted request and returns signed evidence. The wallet rechecks the final message. No wallet connection or funds are needed for the example.

[Check a proposed payment from an agent](docs/agent-guard.md) · [Run a hardware-backed devnet test](docs/capsule-devnet.md) · [Deploy a review worker](docs/capsule-tdx-worker.md)

[Check a transaction](https://qavvi.xyz/capsule-check) · [Wallet Standard](docs/capsule-wallet.md) · [Try the browser demo](https://qavvi.xyz/docs?topic=solana) · [Integrate a wallet](docs/solana-capsules.md) · [Run the local example](examples/solana/demo.mjs)

**Try a local swap review.** Run this command in the project where you installed `@qavvi/capsules`.

```sh
npx --no-install qavvi-capsule-example my-swap
```

The example creates a fresh local worker and writes two test messages to a new folder. Run the two commands it prints. The original keeps a 25 USDC minimum. The second drops it to 20 USDC and fails verification. No RPC, wallet, hardware or funds required.

[Encrypt a review](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-check.md#encrypt-a-review) · [Set a fee cap](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-wallet.md) · [Verify devnet settlement](https://github.com/qavvi/qavvi-agent-kit/blob/main/docs/capsule-settlement.md)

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

- [Chat in Moss](https://chat.qavvi.xyz/) with a Solana wallet. The app checks hardware evidence and encrypts requests to the selected GPU.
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

## Check the standalone offline app

[Verify Qavvi Offline before opening it](docs/offline-app.md). From a trusted kit checkout with Node.js 22 or later, run `node cli/verify-offline.mjs Qavvi-Offline.html`. The command checks the downloaded app against this kit’s build fingerprint. It needs no dependency install or website connection. You can also check the local model file.

## Search files and transcribe voice notes offline

Choose the local models you need. Each has a separate install and download step. Local processing runs on your device without a provider account.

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

## Seven tools, one local bridge

| Tool | What your agent can do |
| --- | --- |
| `quote_devnet_swap` | Preview a direct Raydium swap on Solana devnet without a wallet |
| `quote_mainnet_swap` | Estimate WSOL to USDC from one small mainnet pool without a wallet |
| `search_services` | Find services in the Qavvi catalogue |
| `inspect_service` | Review a service's details before using it |
| `quote_service` | Request pricing and payment requirements |
| `prepare_service_call` | Validate input and prepare a short-lived request for review |
| `execute_service_call` | Execute an approved plan once after rechecking its quote |
| `cancel_service_call` | Revoke a pending approval at the gateway |

The CLI also supports provider configuration publishing and updates, plus local **ML-DSA-65 manifest signing and verification**. These are separate from the seven MCP tools.

Use the [reviewed-call workflow](docs/reviewed-calls.md) to validate and approve requests before execution. It is available through MCP and the JavaScript API.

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
