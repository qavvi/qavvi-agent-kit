# Verify a confidential GPU receipt

A Qavvi GPU receipt lets someone else check a confidential inference signature without reading the conversation. Keep the downloaded JSON file private unless you intend to share its metadata.

## Check the receipt

Use a trusted copy of the verifier and its deployment pins. From a checkout with dependencies installed, run the following command with a version of Node supported by the NEAR AI SDK (24.22.1 or later).

```sh
node cli/verify-gpu-receipt.mjs qavvi-gpu-receipt.json
```

This checks the signature and rechecks the worker evidence against the installed policy. The CLI contacts Intel and NVIDIA to verify public evidence. In the [browser verifier](https://qavvi.xyz/verify), the SDK uses NEAR AI's proxies and NVIDIA's public signing keys. These services can see network information. Verification needs no API key and runs no inference.

For an offline signature check, use this command.

```sh
node cli/verify-gpu-receipt.mjs --offline qavvi-gpu-receipt.json
```

A successful offline check means the public key in the file signed the model ID and both hashes. Anyone can create a key and sign hashes. Establishing that a key belongs to an accepted worker requires the full hardware check or a public key independently authenticated by the recipient.

## What the evidence covers

The format identifier is `qavvi.gpu-receipt.v1`. The browser exports the signature from the model service and the public hardware reports required for the signed model ID. NEAR AI's [inference SDK](https://github.com/nearai/inference-sdk/blob/main/js/docs/verification-guide.md) verifies the original exchange in the browser. The worker signs the following UTF-8 text using Ed25519.

```text
<canonical-model-id>:<lowercase-sha256-request-hex>:<lowercase-sha256-response-hex>
```

The hashes commit to the **exact encrypted HTTP body bytes**, including the surrounding JSON, before any parsing or reserialization. The receipt omits the original bodies, plaintext, private keys, provider credential and completion ID. A recipient who independently retained the encrypted bodies can compare their SHA-256 digests with the verifier output. The file alone cannot tie a particular plaintext transcript, screenshot, account or person to those hashes.

## Which workers must be present?

The verifier uses the exact, case-sensitive model ID in the signed text. Both modes reject unsupported IDs, the wrong number of reports, duplicate quotes or inconsistent challenges and keys. Full verification also requires the exact deployment set below. The table shows abbreviated Compose hashes for readability.

| Signed model ID | Reports | Required deployments |
| --- | ---: | --- |
| `z-ai/glm-5.3-flash` | 2 | `e4b83d92` and `d7871cce` |
| `Qwen/Qwen3.6-35B-A3B-FP8` | 1 | `e4b83d92` |
| `Qwen/Qwen3-VL-30B-A3B-Instruct` | 1 | `e4b83d92` |
| `Qwen/Qwen3.8-27B` | 2 | `e4b83d92` and `32e60a84` |

For GLM and Qwen 3.8, both deployments listed for the selected model must verify and report the same key. The second GLM deployment cannot substitute for the second Qwen 3.8 deployment. Each other Qwen route requires exactly one report. The signature binds the model ID and hashes but cannot identify the physical machine that served the request.

Full verification checks each worker’s Intel TDX report, the claimed signing key, NVIDIA GPU evidence, measured launcher and deployment manager actions. It requires current accepted security status and the [pinned deployment measurements](../review/src/confidential/pins.js). These pins came from previously observed deployments. They provide continuity and do not establish independent source provenance. A changed policy, stale evidence or unavailable verification service can prevent verification. The verifier never treats an inconclusive hardware check as success.

The report includes the worker key, an attestation nonce, measurement logs, deployment configuration and action history. Sharing the file can reveal which model was used and link repeated copies of the receipt or evidence. The original browser provided a fresh challenge. Rechecking a stored challenge proves consistency with the saved evidence and cannot establish current worker liveness or when the exchange occurred. No receipt independently establishes the model weights, response accuracy, data deletion, or post-quantum protection.

### Deployment history

[NEAR’s manager](https://github.com/nearai/compose-manager/blob/c6684d61b1f133ad19c8bfe694a65cdf62ed8f7c/src/main.rs#L1503-L1558) expires superseded records after seven days. This verifier pins the complete eight-event history of the deployment beginning with `e4b83d92` and two specific later digests for the scheduled expiry of the earlier Sage startup and staging entry. Each later digest has an earliest acceptance time checked against your device clock. The GLM-only deployment beginning with `d7871cce` requires one exact 96-event history. The verifier never discards events or accepts an arbitrary shorter history.

### Qwen 3.8 deployment review, December 15, 2026

Fresh public challenges for `Qwen/Qwen3.8-27B` verified Intel TDX and NVIDIA evidence for `e4b83d92` and `32e60a84`. Both reported the same Ed25519 key. The policy accepts the OS beginning with `91fd5d69` only for `32e60a84` on this model. A hardware check does not run inference or test a paid reply.

The [seven recorded actions](../tests/fixtures/qwen38-actions.json) have a canonical SHA-256 digest of `1dd4e7ed9b4e3e25b7e8f30ae239bee50ad36f47ecc9f83f461d846c35f44fe1`. The file hashes matched the published [original](https://github.com/nearai/cvm-compose-files/blob/d848f608bdd90be1f8f28c5b6f904dcedf82f119/prod/qwen3.8-27b-sglang-tp1.yaml) and [updated](https://github.com/nearai/cvm-compose-files/blob/cea9520c5ba08677e5a3e9b8bcdaa6fc611596b3/prod/qwen3.8-27b-sglang-tp1.yaml) Compose files. The NEAR SDK's Sigstore checks matched the following image digests to `.github/workflows/build.yml` in each source repository. The checks cover these builds only. They do not audit the code, establish all image origins or authenticate the model weights.

| Repository | SHA-256 prefix | Verified source |
| --- | --- | --- |
| nearai/compose-manager | `a0c07308` | [bf97be3](https://github.com/nearai/compose-manager/commit/bf97be3eb430e78898622c765a37e22fd40b2d22) |
| nearai/compose-manager | `ae4332fd` | [77abaec](https://github.com/nearai/compose-manager/commit/77abaec8bd6822462714855e1a39c33bf0ff542d) |
| nearai/inference-proxy | `06299260` | [2b02cb7](https://github.com/nearai/inference-proxy/commit/2b02cb787f88fdff8314f01394cf1621aae1177e) |
| nearai/inference-proxy | `5e693c0e` | [dfe2c37](https://github.com/nearai/inference-proxy/commit/dfe2c375ed7c708d9709de9e29e0bdc3501b6560) |

Five time-gated digests cover the [manager’s scheduled retention changes](https://github.com/nearai/compose-manager/blob/77abaec8bd6822462714855e1a39c33bf0ff542d/src/main.rs#L1175-L1248). The [policy tests](../tests/gpu-receipt.test.mjs) reproduce those states by expiring events 1, 2, 4, 5 and 6 in order, seven days after each event. Each state retains the current manager startup and last Compose file digest. The verifier hashes the entire received log and rejects every unlisted state.
