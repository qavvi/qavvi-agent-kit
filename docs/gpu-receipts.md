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
| `z-ai/glm-5.3-flash` | 2 | `e4b83d92` and `d7871cce` with pinned Ed25519 key |
| `Qwen/Qwen3.6-35B-A3B-FP8` | 1 | `e4b83d92` |
| `Qwen/Qwen3-VL-30B-A3B-Instruct` | 1 | `e4b83d92` |
| `Qwen/Qwen3.8-27B` | 2 | `e4b83d92` and `32e60a84` |
| `deepseek-ai/DeepSeek-V4.1-Flash-1017` | 2 | `b18b8dbe` and `e3902667`, with `edabf803` also required for historical three-report receipts |
| `deepseek-ai/DeepSeek-V4.1-Flash-1214` | 2 | `ae58532f` on two approved AMD processors |
| `Qwen/Qwen3.8-27B-abliterated` | 2 | `e4b83d92` and `32e60a84` |
| `deepseek-ai/DeepSeek-V4.1-Flash-1017-abliterated` | 2 | `b18b8dbe` and `e3902667` |
| `deepseek-ai/DeepSeek-V4.1-Flash-1214-abliterated` | 2 | `ae58532f` on two approved AMD processors |

Moss labels the three experimental variants **Research**. They have reduced safeguards and separate signing keys. GLM 5.3 Flash remains the default.

All deployments for a model must report the same signing key. Every current route has its own pinned key. Historical receipts can verify against one complete archived deployment set. New requests always require the current set. The signature binds the model ID and hashes but cannot identify the physical machine that served the request.

**GLM receipts from the worker restart on December 16, 2026 UTC.** NEAR briefly reported one GLM worker. A receipt saved during this interval with only one worker report cannot be verified by this release, even in offline mode. There is no way to distinguish it from a receipt with its second report removed. The verifier rejects both.

Full verification checks the signing key, NVIDIA GPU evidence and the CPU report. Intel TDX workers also require the measured launcher and deployment manager actions. AMD SEV-SNP workers require the approved launch measurement, static deployment manifest and exact pair of processor fingerprints. It requires current accepted security status and the [pinned deployment measurements](../review/src/confidential/pins.js). These pins came from previously observed deployments. They provide continuity and do not establish independent source provenance. A changed policy, stale evidence or unavailable verification service can prevent verification. The verifier never treats an inconclusive hardware check as success.

The report includes the worker key, an attestation nonce, measurement logs, deployment configuration and action history. Sharing the file can reveal which model was used and link repeated copies of the receipt or evidence. The original browser provided a fresh challenge. Rechecking a stored challenge proves consistency with the saved evidence and cannot establish current worker liveness or when the exchange occurred. No receipt independently establishes the model weights, response accuracy, data deletion, or post-quantum protection.

### AMD workers and additional models, December 22, 2026 UTC

NEAR inference SDK 0.5.0 checks the AMD certificates, revocation list, signed reports, challenge and key binding. Each DeepSeek 1214 worker must match the launch measurement beginning with `88eb78db` and deployment beginning with `ae58532f`. The attested Compose file matched [the published deployment](https://github.com/nearai/cvm-compose-files/blob/e943baaeb422779a47b1cece10c5535df5fceb5c/prod/deepseek-v4.1-flash-1214-vllm-pd4.yaml) after removal of the final newline. Both DeepSeek revisions use the existing maximum reservation. An AMD verification may contact AMD's certificate service, which sees the client's IP address and the worker's public certificate identifier.

### Deployment review, December 22, 2026 UTC

Fresh challenges verified the original five routes. After the expansion, a short guest chat on each of the nine production routes returned a reply and a receipt. The command-line verifier checked the signature and hardware evidence for all nine receipts. These checks establish that the routes answered at the time of the test. They do not measure output quality or sustained capacity.

The shared worker added [two Qwen 3.6 events](../tests/fixtures/near-dec21-update.json) to its earlier 40-event log. The [signed manifest](https://github.com/nearai/cvm-compose-files/commit/e943baaeb422779a47b1cece10c5535df5fceb5c) matched the measured file hash. The image digest `sha256:da494a7dc83f9e686d1f0d5b3d4fdf493d58e4a9bc8d7a442c74d3635c273a90` passed Sigstore verification against [the proxy build](https://github.com/nearai/inference-proxy/actions/runs/50336370526/attempts/1) at commit `90369069c17ed643dabe7091c280746721551343`. The verifier allows the full new log and its ordered seven-day expiration states for zero-based indexes 3 through 31 and 34 through 40. The previous log remains valid for saved receipts only.

DeepSeek V4.1 Flash 1017 now requires the two measured workers beginning with `b18b8dbe` and `e3902667` and the same production signing key. Saved receipts can also verify against the historical three-worker set that included `edabf803`. A fresh check sends no prompt and cannot establish that generation succeeded.

### Gateway review, December 20, 2026 UTC

The new gateway Compose hash is `38f2b5bb0a6d02b3639073dd833913122dc43fc30afcb874c23ad60db7c895c1`. Only the three cloud API image references changed. Substituting the previous image digest reproduced the December 17 Compose hash exactly. Sigstore verified image SHA-256 `1742389d668462b3f11a01958b766934625734459cf20ff29d8c78a21147c1c9` against [NEAR’s build](https://github.com/nearai/cloud-api/actions/runs/50370037140/attempts/1) at [commit 9b16f5f](https://github.com/nearai/cloud-api/commit/9b16f5ffc82e481a6e1480be8920cf486f9fad0d).

All five models passed fresh hardware checks both directly through NEAR and through Qavvi’s relay. The gateway OS, worker measurements and key checks stayed unchanged. The verifier rejects the superseded gateway for new calls. These checks establish build origin and deployment identity. They do not audit the code, run inference or establish post-quantum encryption for chat.

### Proxy and model worker review, December 18, 2026

The replayable [December 17 and 18 events](../tests/fixtures/near-dec18-update.json) extend the previous worker histories. Fresh Intel TDX and NVIDIA checks directly through NEAR and through the Qavvi relay matched the same five routes. The gateway, launcher and OS measurements stayed the same. GLM and DeepSeek retained their expected signing keys. These checks used no prompts or inference credits.

The measured file hashes matched eight files in four signed NEAR Compose commits. The [proxy and SGLang rollout](https://github.com/nearai/cvm-compose-files/commit/c3a26e27002382372367563766c0b45414bcb525) disabled unsupported proxy routes and added container privilege restrictions for the Qwen engines. The shared worker briefly used [the earlier proxy](https://github.com/nearai/cvm-compose-files/commit/5ef0caa4f90239cb2ec4aef6f6af597b9b90fe2d), then restored the new proxy. Its history also records nginx and Sage restarts, an audio engine change, a [Sage image pull, GLM proxy and FLUX update](https://github.com/nearai/cvm-compose-files/commit/4995487837a54772d915aa66263f9c49c5773a8f) and [per-request FLUX media directories](https://github.com/nearai/cvm-compose-files/commit/dd62d73d600dab828a9cacf6e7dfeb0caddda4d7).

We checked the following build attestations with the [NEAR SDK's Sigstore verifier](https://github.com/nearai/inference-sdk/blob/main/js/docs/verification-guide.md#optional-image-build-provenance). The checks establish build identities for these images. They do not audit the application code, authenticate model weights or establish the source of every co-hosted image.

| Image | SHA-256 prefix | Verified source commit |
| --- | --- | --- |
| Inference proxy | `976f147a` | [0143b9e](https://github.com/nearai/inference-proxy/commit/0143b9ed93f6848b21b897d14bd94d8505758e15) |
| Earlier proxy | `b1b4ae8e` | [23ab190](https://github.com/nearai/inference-proxy/commit/23ab1909f5dc45f4149a71e9ebf9d5d08316a05b) |
| SGLang secure r5 | `10878688` | [b94e986](https://github.com/nearai/cvm-compose-files/commit/b94e986a2caed6f68faf7a9601fc961d25cabd72) |
| Sage pull helper | `91fdff3c` | [8e07c35](https://github.com/nearai/compose-manager/commit/8e07c3583909c9ab9da94d883e87add1ae90832d) |

The [verification tests](../tests/gpu-receipt.test.mjs) reconstruct the complete logs. For each DeepSeek deployment, three superseded actions had already expired. The verifier accepts only the reviewed digest or a specific later digest after the [manager's seven-day retention period](https://github.com/nearai/compose-manager/blob/77abaec8bd6822462714855e1a39c33bf0ff542d/src/main.rs#L1175-L1248). Event numbers below start at one. Older generations can verify saved receipts but cannot authorize new requests.

| Worker | Current events | Events eligible for expiry in order |
| --- | ---: | --- |
| Shared | 40 | 4 to 32, 35 to 39 |
| GLM | 108 | 96 to 107 |
| Qwen 3.8 | 11 | 2 to 10 |
| DeepSeek `b18b8dbe` | 6 | 2 to 5 |
| DeepSeek `e3902667` | 48 | 44 to 47 |
| DeepSeek `edabf803` | 12 | 4 to 11 |

### Gateway and shared worker review, December 17, 2026 UTC

Fresh public challenges through Qavvi and directly to NEAR verified all five model routes with the same gateway measurements and worker logs. The operating systems, worker launchers and expected signing keys were unchanged. The gateway Compose hash is `f8d01d5b5d8ba4b1f594a7bb92a9283f339435fd1da044860febaa9dc4a95e5d`. The only change in its measured configuration was three references to the cloud API image. Its Sigstore build attestation binds image SHA-256 `60e0abbc7d01d200341277fc6198280cf3d419f7a4e0a1422472be346e0cbf22` to [NEAR’s build](https://github.com/nearai/cloud-api/actions/runs/49956606969/attempts/1) at [commit 0b9a375](https://github.com/nearai/cloud-api/commit/0b9a3756b1f2247f729f3ccc6fab275067422b22). This checks build provenance. The code has not been independently audited.

The shared worker retained the previous 20 actions and added [three events](../tests/fixtures/near-dec17-update.json). The manager staged and stopped the FLUX services using [the earlier manifest](https://github.com/nearai/cvm-compose-files/blob/955b371a192d46352909002d64f8c75ea3be28c5/prod/pack-small-models.yaml), then started nginx with [the updated manifest](https://github.com/nearai/cvm-compose-files/blob/c3bb7d738965595a4d0764e27138e09485ea1132/prod/pack-small-models.yaml). Both manifest hashes matched the measured actions. The resulting digest is `efeffc308f1caf05ba964803f940b1ed285f231843bdd6665d376ef10e9139da`. The live policy accepts this log and the exact ordered expirations of events 6 through 22 after seven days under the [manager’s retention rules](https://github.com/nearai/compose-manager/blob/77abaec8bd6822462714855e1a39c33bf0ff542d/src/main.rs#L1175-L1248). The 20-event log remains valid only for saved receipts.

### Shared worker update, December 16, 2026 at 22:16 UTC

The shared worker staged and started the Qwen3 VL service at 22:09 and 22:12 UTC. The [two additional events](../tests/fixtures/near-dec16-update.json) reference the [same reviewed manifest](https://github.com/nearai/cvm-compose-files/blob/955b371a192d46352909002d64f8c75ea3be28c5/prod/pack-small-models.yaml) with SHA-256 `9bfdebbea22bd3536b0a4998174a872957f69166501f0b0d2623b877c6506af6`. Public challenges for GLM, Qwen 3.6 and Qwen 3.8 verified the new 20-event log with digest `7e78fb94e485787e456f1213c12ef99e090a5d7996032677e9a57a76294e8217`. Each model still requires its own fresh hardware check before use.

The [manager’s retention rules](https://github.com/nearai/compose-manager/blob/77abaec8bd6822462714855e1a39c33bf0ff542d/src/main.rs#L1175-L1248) allow events 6 through 19 to expire in order after seven days. The earlier 18-event log is accepted only for stored receipts. Other workers retain their existing pins.

### Deployment review, December 16, 2026 at 22:03 UTC

Fresh public challenges verified Intel TDX and NVIDIA evidence for all five models. All three DeepSeek workers presented the Ed25519 public key `236f5a6b91dd47dc3b7b36e43d4eb531a042ffb8f8fbf3a1555b78cef4fdda4c`. A research variant uses the same deployments with a different key. The client rejects that key. A hardware challenge runs without a prompt and makes no inference request.

The [reviewed update](../tests/fixtures/near-dec16-update.json) includes complete DeepSeek logs and the changes to the [earlier shared and GLM logs](../tests/fixtures/near-dec16-actions.json). The measured file hashes matched NEAR’s [DeepSeek deployment](https://github.com/nearai/cvm-compose-files/blob/9a35b9fb514e09ecb3a39ec3820f11a8d447b4a1/prod/deepseek-v4.1-flash-1017-vllm-pd4.yaml), [shared deployment](https://github.com/nearai/cvm-compose-files/blob/955b371a192d46352909002d64f8c75ea3be28c5/prod/pack-small-models.yaml) and [GLM deployment](https://github.com/nearai/cvm-compose-files/blob/955b371a192d46352909002d64f8c75ea3be28c5/prod/glm-5.3-flash-vllm-pd2x2.yaml).

| Deployment | Events | Events eligible for removal in order after seven days |
| --- | ---: | --- |
| Shared | 18 | 6 through 17 |
| GLM | 106 | 96 through 105 |
| DeepSeek `b18b8dbe` | 7 | 1, 2, 3, 5, 6 |
| DeepSeek `e3902667` | 49 | 44 through 48 |
| DeepSeek `edabf803` | 13 | 4 through 10, 12, 13 |

Each allowed log must match an exact SHA-256 digest in the [policy](../review/src/confidential/pins.js). The manager may remove superseded events in the listed order after each event reaches seven days. The policy checks the full log including event order, with an earliest acceptance time for each digest. The separate Qwen 3.8 worker stayed unchanged.

### Earlier deployments, December 16, 2026 UTC

Fresh public challenges verified Intel TDX and NVIDIA evidence for the original four models. After the worker restart, both GLM reports returned the public key `5a0210f2442c79355784f9de021985429561da5bacc3a4424b01ac52b7e0caff`. The gateway Compose measurement changed to `c3044094e32352e601df9c3cf5ed9356b6f373f5e02b74585dc14392c6ac03ab`. The OS measurements stayed the same. If a fresh challenge returns different software, an unexpected GLM key or a different worker set, the client stops before sending the prompt.

The [observed action logs](../tests/fixtures/near-dec16-actions.json) matched the published [Sage image pull](https://github.com/nearai/cvm-compose-files/blob/93fc07fc2d98342b465b77bf701e4652327b1742/prod/util-pull-sage.yaml), [shared deployment](https://github.com/nearai/cvm-compose-files/blob/93fc07fc2d98342b465b77bf701e4652327b1742/prod/pack-small-models.yaml) and [Qwen 3.8 configuration](https://github.com/nearai/cvm-compose-files/blob/9a35b9fb514e09ecb3a39ec3820f11a8d447b4a1/prod/qwen3.8-27b-sglang-tp1.yaml) file digests. The shared manager retains the latest startup and deployment records. The Qwen 3.8 manager can prune events 2 through 8 in order seven days after each event. [Regression tests](../tests/gpu-receipt.test.mjs) check every permitted digest and its earliest acceptance time. A changed or shortened sequence outside this list fails verification.

At 08:46 UTC we verified a fresh challenge for each route after NEAR updated the shared worker. The OS, launcher, gateway and GLM signing key matched the earlier review. We compared all eleven additional events with the previous ordered logs. The three distinct file hashes matched the two shared manifests and the staged GLM manifest.

| Worker | Reviewed change | Full action log SHA-256 |
| --- | --- | --- |
| Shared | Five staging records, two activations and three nginx restarts. The [new shared file](https://github.com/nearai/cvm-compose-files/blob/9a35b9fb514e09ecb3a39ec3820f11a8d447b4a1/prod/pack-small-models.yaml) updates the proxy, SGLang images and labels. | `2a32dbac2c707575156e8e50859d71f963c9e3acea8665769efdea957a620fbc` |
| GLM | One [staging record](https://github.com/nearai/cvm-compose-files/blob/955b371a192d46352909002d64f8c75ea3be28c5/prod/glm-5.3-flash-vllm-pd2x2.yaml) after the original 101 events. Staging alone does not demonstrate activation. | `d96c4dcc75d050108654bea9204b985a442e948aabd50d6aee0c9b496556f983` |

The verifier also allows exact, time-gated logs after the manager’s seven-day retention window. These remove events 6 through 14 and 16 in sequence from the shared log and events 96 through 100 and 102 from GLM. Both keep the latest deployment. Earlier six-event shared and 101-event GLM logs remain valid only for stored receipts from the same deployment generation. Current and historical reports cannot be combined. The unchanged Qwen 3.8 worker can appear in either set.

The updated SGLang image and staged router have build workflow revisions that differ from their listed source revisions. Their exact source provenance remains unverified.

The NEAR SDK verified these image digests against Sigstore build attestations. This review did not establish the provenance of every image or audit the source code.

| Component | SHA-256 prefix | Source |
| --- | --- | --- |
| Gateway API | `008c1a34` | [nearai/cloud-api](https://github.com/nearai/cloud-api/commit/6065bcc48f1c8b07097642146f06ef05396c2d73) |
| Gateway ingress | `9e9aacb7` | [nearai/cvm-ingress](https://github.com/nearai/cvm-ingress/commit/5654d298a2d1f8a9e7f42325ac7dfbe8c8824bc9) |
| Compose manager launcher | `91fdff3c` | [nearai/compose-manager](https://github.com/nearai/compose-manager/commit/8e07c3583909c9ab9da94d883e87add1ae90832d) |
| GLM and Qwen 3.8 proxy | `b1b4ae8e` | [nearai/inference-proxy](https://github.com/nearai/inference-proxy/commit/23ab1909f5dc45f4149a71e9ebf9d5d08316a05b) |

If NEAR returns HTTP 503 without a `Retry-After` header, Qavvi’s relay waits one second and retries the public attestation GET once, with the same challenge and deadline. It never retries invalid evidence, inference or payments.

When the local clock precedes NVIDIA’s token validity window, the client requests one fresh verdict for the same public hardware evidence in the next second. The SDK still checks the token’s time, signature and nonce. This check never sends a prompt or retries inference.

### Archived deployments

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
