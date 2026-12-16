# Confidential inference from Node.js

Call a confidential GPU from inside your app. The client verifies the selected worker, encrypts text on the calling machine and checks a signed receipt before returning an answer. You need no local HTTP server, wallet, Qavvi account or provider key. Shared capacity and quotas apply.

Use Node.js 24.22.1 or later and the full [Agent Kit](https://github.com/qavvi/qavvi-agent-kit). The standalone Solana SDK is a different package. In a trusted checkout, run `npm ci --ignore-scripts` and put the example in an `.mjs` file in the checkout root. For an existing application, install the reviewed local checkout with `npm install --ignore-scripts /absolute/path/to/qavvi-agent-kit` after installing the checkout's dependencies. Keep your dependency lockfile and review changes to worker pins before upgrading.

## Verify hardware first

This example sends no prompt. Verification contacts Qavvi and hardware evidence services. It makes no inference call and reserves no capacity.

```js
import { createConfidentialClient } from "qavvi-agent-kit/confidential"

const client = createConfidentialClient({
  model: "Qwen/Qwen3.6-35B-A3B-FP8",
  maxCalls: 1
})
const { model, verifiedAt, gateway, workers } = await client.verify()
console.log(model, new Date(verifiedAt).toISOString(), gateway, workers)
```

The gateway and worker values are deployment hashes. A check covers the time it ran. The SDK checks fresh evidence on every chat call, even if you skip `verify()`.

## Send a prompt and save evidence

Append the following code to the example to request one answer and save the receipt. It uses Qavvi's shared allowance. The file creation fails if the path already exists. Keep the answer in your app and avoid logging sensitive text.

```js
import { writeFile } from "node:fs/promises"

const reply = await client.chat({
  messages: [{ role: "user", content: "Describe tides in one sentence." }],
  max_tokens: 128
})
await writeFile("gpu.receipt.json", JSON.stringify(reply.receipt), {
  mode: 0o600, flag: "wx"
})
```

Read `reply.text` for the answer. A finish value of `"length"` indicates truncation. Optional `reply.usage` includes the provider's input, output and overall token counts. The [receipt](gpu-receipts.md) contains the worker signature and public attestation reports. It binds the model and hashes of the encrypted exchange. It cannot establish a plaintext transcript or the accuracy of the answer.

Run `node cli/verify-gpu-receipt.mjs gpu.receipt.json` in the checkout to check the signature and hardware evidence separately.

## Allowed settings

- Choose exactly one model from `Qwen/Qwen3.6-35B-A3B-FP8`, `Qwen/Qwen3.8-27B`, `Qwen/Qwen3-VL-30B-A3B-Instruct`, `z-ai/glm-5.3-flash` or `deepseek-ai/DeepSeek-V4.1-Flash-1017`. Model selection is fixed per client.
- Set `maxCalls` to a whole number from 1 to 100. Every accepted chat consumes one attempt, including failures. Read `client.remaining` to check the local budget. The server enforces separate limits. Constructing a fresh instance starts a fresh local budget.
- Send 1 to 17 plain text messages with roles `system`, `assistant` or `user` and at most 12,000 UTF-16 code units combined. The request limit is 96 KiB of JSON. The client allows either `max_tokens` or `max_completion_tokens` from 1 to 2,048. The default is 1,024. Optional settings include `temperature` from 0 to 2, `top_p` from 0 to 1, `n: 1` and `store: false`.
- The client handles one check or chat at a time. Invalid settings and overlapping calls fail locally before consuming a chat attempt. A model check uses a 90-second deadline and chat uses 100 seconds. Failed calls never trigger another inference request or a model change. A failure after dispatch can still consume provider quota.
- Images, tools, streaming and custom endpoints are unavailable in this entry point. Use the [local relay](private-relay.md) for an OpenAI-compatible endpoint.

## Privacy boundary

Your app, its dependencies, the calling machine and the verified GPU worker handle plaintext. Encrypting in a Node server leaves that server able to read the user's text. The client does not automatically mask identifiers. Redact sensitive information before calling it.

The fixed relay at `https://chat.qavvi.xyz/api/confidential/v1/` handles encrypted chat bodies and can observe metadata such as the IP address, model, time, size and reported usage. The [NEAR AI SDK](https://github.com/nearai/inference-sdk/blob/main/js/docs/verification-guide.md) checks Intel and NVIDIA evidence against pinned deployments. HTTPS terminates at Qavvi, so the client does not bind the gateway quote to Qavvi's TLS certificate. This route uses classical encryption and Ed25519 signatures. The separate [Capsules review protocol](solana-capsules.md) uses hybrid post-quantum encryption for Solana messages.
