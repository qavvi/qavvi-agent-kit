# Private relay for local apps

The local relay provides an OpenAI-compatible endpoint for trusted desktop apps and scripts. Hardware checks and local tools work without a wallet. Qavvi’s hosted chat requires a wallet session. This CLI cannot sign in to Moss and never forwards your local bearer key or arbitrary client headers to the hosted service.

For hosted chat, use [Moss](https://chat.qavvi.xyz/) or [the Node client in an authenticated app](confidential-client.md). For an OpenAI-compatible endpoint with your own provider account, see [direct GLM inference](near-direct.md). The hosted examples below describe the relay interface. An unauthenticated completion on the protected route returns HTTP 424 with `wallet_required` after the hosted service rejects it. Keep wallet sessions out of the local API key.

## Start the relay

Use a trusted checkout with Node.js 24.22.1 or later. Check a worker before starting the local server.

```sh
npm ci --ignore-scripts
npm run private:verify -- Qwen/Qwen3.6-35B-A3B-FP8
npm run private:serve
```

The verification command contacts Qavvi and hardware evidence services. It checks the gateway and model deployment measurements without sending a prompt or requesting inference. A successful check does not reserve capacity. Each chat request verifies the evidence again.

Configure a **trusted local client** with these settings.

| Setting | Value |
| --- | --- |
| OpenAI base URL | `http://127.0.0.1:4107/v1` |
| API key | The local secret from `~/.qavvi/relay.key`, excluding the final newline |
| Model | Choose an exact [confidential model ID](gpu-receipts.md#which-workers-must-be-present). Research variants have reduced safeguards. |
| Automatic retries | Off, for example `maxRetries: 0` in the OpenAI JavaScript client |
| Client timeout | At least 110 seconds |

On macOS and Linux the relay creates an owner-only key on first start. To supply your own instead, set `QAVVI_LOCAL_KEY` through your local secret manager to 32 random bytes encoded as 64 lowercase hex digits. This is required on platforms without POSIX file permissions. Anyone with that key and local access can consume the relay allowance. Avoid cloud-synced client settings and proxying localhost. Do not expose the port, use a hosted API console or paste the key in chat. Use one relay and key per trust boundary. To rotate an automatically generated key, stop the process, remove only the local `relay.key` file, restart, and update your client.

## Restrict an app to one confidential model

To prevent a client from silently switching models, stop the current relay and start a session with an exact, case-sensitive model ID from the table above.

```sh
npm run private:serve -- --model Qwen/Qwen3.8-27B --limit 10
```

- Refresh the client's model list. Authenticated `GET /v1/models` lists only `Qwen/Qwen3.8-27B`. Any other model ID returns HTTP 400 locally, before a quota check, hardware verification or inference. This costs no attempt. The relay never retries or selects a substitute.
- `--model` works alone. The default is 10 attempts per process across all clients using this relay. An accepted chat spends an attempt even if verification or inference fails. Once the cap is reached, further valid requests return HTTP 429. A restart resets this local counter. Hosted quotas still apply.
- `--limit` requires `--model`. Use a decimal integer from 1 to 100 without leading zeros. If `QAVVI_LOCAL_ATTEMPTS` is set, it supplies the default and any explicit limit must match. Unknown models, duplicate flags and combinations with Studio, retrieval or speech flags stop startup.

This setting controls routing through this process. It does not reserve GPU capacity, change the encryption and verification or prevent your app from contacting another API directly.

## Serve a signed Studio agent

Use a custom specialist in an OpenAI-compatible desktop app. For example, customize [Line Editor](https://qavvi.xyz/studio?preset=line-editor) with a 100-word limit. Export the signed file from **Share**. Read the instructions, obtain the signing key fingerprint separately and [check the export](studio.md). Stop any running local relay first.

Use the original file path and replace `HEX` with the trusted 64-character SHA-256 fingerprint.

```sh
npm run private:serve -- --agent agent.json --fingerprint HEX --require-checks
```

1. Start the relay. It verifies the ML-DSA-65 signature and fingerprint before listening. It reads the file once. Changing the file requires a restart. The command makes no inference request.
2. Use the client settings above and refresh your model list. Select the single `qavvi-agent-…` ID printed on startup. Its suffix is the SHA-256 digest of the entire signed file. Each fresh export gets a new model ID. Authenticated `GET /v1/models` also returns the underlying GPU model, token ceiling, number of checks and strict mode setting under `data[0].qavvi`.
3. Turn off system prompts, automatic sampling settings and tools in your client. Use the agent ID in the script below in place of the raw model ID. Omit `max_tokens` to use the signed limit. This mode accepts up to seven prior user and assistant pairs followed by one user message, all in plain text. Leave space for the agent’s system message within the 12,000 character budget.
4. Send a draft. The relay prepends the signed instructions, the same task guidance as Studio and the configured output rules. The underlying model runs on a remote verified GPU. The relay rejects raw model IDs, system messages, sampling overrides, tools and token requests above the signed limit with HTTP 400 before counting an attempt. A smaller token budget is allowed.

**Checking replies.** The HTTP header `X-Qavvi-Checks` reports passed checks over configured checks, such as `2/3`. A value of `0/0` means no checks were set. `X-Qavvi-Words` reports the local word count. With `--require-checks`, at least one word or phrase rule must be configured. The relay withholds truncated replies and replies that fail any such rule. Omit the flag to report only. In either mode the relay withholds replies if reported completion usage exceeds the requested budget. It does not independently tokenize replies. A withheld response returns HTTP 422 with a receipt path, even for buffered streaming. It still consumes an attempt. No automatic retry occurs.

**Trust limits.** The relay verifies the settings and sends the specified instructions. A model may ignore them or reveal them in an answer. Keep secrets out of the settings and redact sensitive messages yourself. Local [word and phrase checks](studio.md#test-a-saved-answer-offline) cannot assess meaning, correctness or safety. They are separate from the GPU receipt, which covers the encrypted exchange. This Studio mode runs one agent at a time and cannot be combined with local search or speech flags.

## Try a script

This Node.js example sends **one inference request** when run. It reads the local key directly and saves a receipt in the current directory. It writes neither the key nor the reply to the terminal. The relay only accepts direct, authenticated requests to the numeric loopback address. Browser origins and cookies are refused.

```js
import { readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const base = "http://127.0.0.1:4107/v1";
const key = process.env.QAVVI_LOCAL_KEY ??
  (await readFile(join(homedir(), ".qavvi", "relay.key"), "utf8")).trim();
const headers = { Authorization: "Bearer " + key };
const response = await fetch(base + "/chat/completions", {
  method: "POST", redirect: "error",
  headers: { ...headers, "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "Qwen/Qwen3.6-35B-A3B-FP8",
    messages: [{ role: "user", content: "Describe tides in one sentence." }],
    max_tokens: 128
  })
});
if (!response.ok) throw Error("No reply, HTTP " + response.status);
const { id, choices } = await response.json();
const answer = choices[0].message.content;
const receipt = await fetch(base + "/receipts/" + encodeURIComponent(id), {
  headers, redirect: "error"
});
if (!receipt.ok) throw Error("Receipt unavailable");
await writeFile("receipt.json", await receipt.text(), { flag: "wx", mode: 0o600 });
```

Run `node cli/verify-gpu-receipt.mjs receipt.json` to [verify the hardware evidence and signature](gpu-receipts.md). Only the last four receipts are kept in memory, each for up to five minutes or until shutdown. They bind the model and hashes of the encrypted exchange. They do not authenticate a plaintext transcript.

## API and limits

- `GET /v1/models` lists locally permitted model IDs without checking capacity.
- `POST /v1/chat/completions` accepts one to 17 text messages with roles `system`, `user` or `assistant`. The limit is 12,000 UTF-16 code units combined and 96 KiB of JSON. Set either `max_tokens` or `max_completion_tokens` from 1 to 2,048. The default is 1,024. Optional settings are `temperature`, `top_p`, `n: 1`, `store: false`, `stream` and `stream_options.include_usage`. Other fields, images, tools and the Responses API are unsupported.
- With `stream: true`, server-sent events arrive together after verification. No partial text is released before the worker signature checks pass. Usage appears when available.
- `GET /v1/receipts/{id}` returns the GPU receipt for the local completion ID. The response header `X-Qavvi-Receipt` also gives this path. Every endpoint requires the same local bearer key.
- The relay allows one active request and ten valid hosted chat attempts per process by default. Set `QAVVI_LOCAL_ATTEMPTS` from 1 to 100 to adjust the local cap. The hosted limits are independent. A failed check can consume an attempt. A failure after dispatch can consume remote quota. The relay never automatically resubmits a completion.
- HTTP 400 indicates unsupported input. Check the local key for 401 and the host or browser headers for 403. For 424, check availability and run `private:verify` before another request. HTTP 429 means another local request is running or the local cap has been reached. There is no fallback to a different or unencrypted model.

## Trust boundaries

The app, operating system, local loopback transport and Node process can see your text. Choose a client that does not send diagnostics, prompts or chat history elsewhere. The relay writes no prompt or answer logs. It does not mask sensitive information. A compromised device or dependency can defeat these protections.

The [NEAR AI SDK](https://github.com/nearai/inference-sdk/blob/main/js/docs/verification-guide.md) verifies fresh Intel or AMD processor reports and NVIDIA GPU evidence against pinned deployments. Qavvi terminates HTTPS, so the SDK does not bind the gateway quote to the Qavvi TLS certificate. The SDK encrypts the prompt locally for the attested worker and checks its Ed25519 signature over the encrypted exchange. The worker handles plaintext. Qavvi's relay can see metadata such as IP, model, timing, sizes and reported usage. Evidence services receive hardware verification requests. This route uses classical encryption and signatures. It is separate from [QSP sealed inference](sealed-client.md).

## Optional local models

Use the [optional local encoder](local-search.md) to enable embeddings and reranking on this device. The local-only option disables hosted chat routes.


Enable [local English transcription](local-speech.md) with `npm run private:speech`. Choose one server mode at a time. After installing the optional models, use these flags with `npm run private:serve --`.

| Flags | Local models | Hosted chat |
| --- | --- | --- |
| None | None | Enabled |
| `--local-only` | Search | Disabled |
| `--speech-only` | Speech | Disabled |
| `--local-only --with-speech` | Search and speech | Disabled |
| `--with-retrieval` | Search | Enabled |
| `--with-speech` | Speech | Enabled |
| `--with-retrieval --with-speech` | Search and speech | Enabled |

Only chat consumes hosted attempts. All routes use the same bearer authentication and accept one active operation at a time. The optional local routes do not issue GPU receipts.
