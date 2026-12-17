# Dedicated Qavvi inference guest

This is a separate Intel TDX deployment for one CPU model. Its only public port is 8787. The guest has no wallet keys or transaction service. Give it its own instance, release record, measurements, bearer and signing fingerprint. Changing a wallet deployment in place invalidates its existing pins.

## What the guest runs

- The ingress checks its own TDX quote against approved measurements before generating a fresh ML-DSA-65 signing identity. Each challenge gets a new ML-KEM-768 + X25519 key. Its secret lives in this process and expires after five minutes or one use.
- A second container runs [llama.cpp b13302](https://github.com/ggml-org/llama.cpp/releases/tag/b13302) and [Qwen3 0.6B Q4_K_M](https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/tree/50968a4468ef4233ed78cd7c3de230dd1d61a56b). It has no network interface to other hosts, Dstack socket, credentials or writable model directory. The measured boot code checks download sizes and SHA-256 hashes. The runtime checks both hashes independently before loading either artifact.
- Decryption, local inference and reply encryption share the same measured VM. The plaintext crosses a Unix socket inside this VM. The relay sees metadata, sizes, timing, the public manifest, hardware evidence and encrypted records. The security boundary includes the client, measured code, model, hardware, Intel attestation trust chain and approved pins. Intel hardware signatures remain classical. A signed reply authenticates encrypted exchange hashes and does not certify model quality.
- The worker processes one completion at a time. Each request carries its own conversation, with no server-side history API. The model context is 8192 tokens including formatting and output. A 12000-character payload can still exceed that limit. The server disables context shifting and rejects failed completions. There is no model fallback. Prompt caching and logs are disabled. Process memory can retain plaintext during execution.

## Reproduce the release

From the Agent Kit checkout run these commands with Node 24, npm and Python 3.

```sh
npm ci --ignore-scripts
node --test tests/inference-tdx.test.mjs
node deploy/inference-tdx/check-release.mjs
umask 077
release="$(mktemp -d)"
python3 deploy/inference-tdx/build.py "$release"
```

The clean build reuses only the locked dependency packer from the Capsule release. Compare all three reported digests to [artifact-pins.json](artifact-pins.json). The release checker also executes the ingress entrypoint on intact and damaged local bundles without contacting hardware. To run the optional real-model test, launch llama.cpp with the pinned model and the arguments in [compose.yml.in](compose.yml.in), replacing the host path with a private Unix socket ending in `.sock`. Set `QAVVI_TEST_LLAMA_SOCKET` to this path before running the tests. Local tests use a quote stub and cannot establish hardware isolation.

Publish only the generated `qavvi-tdx-worker-<archiveSha256>.tgz` under `https://qavvi.xyz/sdk/` at the exact filename. Download it independently, requiring HTTPS, status 200, no redirects and the expected SHA-256. Keep the release directory, bearer and environment files private.

## Enroll a new guest

Use the [Dstack enrollment guide](../../docs/capsule-dstack-enrollment.md) for the supported `tdx.small` profile, fresh bearer generation, port policy, authenticated launch record and two-phase environment update. Use the inference build above and a separate app named `qavvi-inference`. Never use the Capsule app ID, instance ID or deployment command unchanged. Creating a VM can incur charges.

1. Start only the measured inference Compose file with `QAVVI_TDX_MEASUREMENTS=unconfigured` and the new bearer hash. The sole route is authenticated `POST /inference/enroll`. It returns evidence for a fresh 64-byte challenge under the existing Dstack enrollment domain.
2. Save the authenticated control plane launch record to `$release/launch.json`. Run `node deploy/inference-tdx/enroll.mjs "$release/launch.json"`. This verifies the inference Compose digest, the independently reconstructed launch and the Intel quote before creating `measurements.json`.
3. Update the encrypted environment in place on this new guest using the base64 of those exact measurements. Keep all other settings identical. Wait for model startup. The worker rejects inference if the model is unavailable. Verify the guest's fresh signing fingerprint and measurement set over an independent channel before enabling the route. Every restart generates another signing identity.
4. Challenge the guest with a fresh client nonce, verify the full evidence and run a synthetic completion. Verify its signed response and replay rejection before publishing any routing configuration. Keep the bearer on the relay. Disable the route if any check fails.

## Wire format

Both endpoints accept a single bearer-authenticated JSON POST with a fixed Content-Length. Enrollment is disabled in serving mode.

- `/inference/attest` accepts only `{nonce}`, a fresh lowercase hexadecimal encoding of 32 random bytes. It returns `{manifest,attestation:{nonce,quote}}`. The quote uses standard base64. Require `private-worker`, model `qwen3-0.6b`, the approved signing key fingerprint and an unexpired [sealed manifest](../../docs/sealed-protocol.md). Recompute REPORTDATA via [inferenceReportData](../../src/inference/worker.js) using the original client nonce. Verify the exact quote and independently approved measurements before encryption.
- `/inference/chat` accepts only `{manifest,request}` from that session. Encrypt `{messages,max_tokens}` with the signed one-use key. The worker accepts 1 to 33 text messages, ending in a user message, and 1 to 512 output tokens. It returns the sealed reply with its signed receipt. Open it using the original session so the client checks the request and response hashes and the signature. A failed or ambiguous call must never trigger a plaintext retry.
