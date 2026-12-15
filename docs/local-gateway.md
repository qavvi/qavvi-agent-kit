# Review external AI requests locally

Use an existing provider account with a local Chat Completions client. Qavvi masks detected personal details across the conversation and shows the exact outgoing JSON on your computer. Nothing goes to the provider until you approve that specific request in the terminal. To try the review and receipt behavior offline, run `node --test tests/local-gateway.test.mjs`. The tests use synthetic data and simulated providers.

**Who can read it?** The provider receives the approved text over HTTPS under your account and can retain it according to your agreement. Qavvi's hosted service is outside this path. For an encrypted connection to a verified GPU using Qavvi's shared allowance, use the separate [confidential relay](private-relay.md).

## Start the gateway

Use a trusted checkout with Node.js 24.22.1 or later. Run `npm ci --ignore-scripts` once. Use your secret manager to supply only the selected provider's key to the gateway process. Keep it out of command arguments, client settings, source control and chat.

| Provider flag | Environment variable | Fixed Chat Completions destination |
| --- | --- | --- |
| `openai` | `QAVVI_OPENAI_KEY` | [api.openai.com](https://developers.openai.com/api/reference/python/resources/chat/subresources/completions/methods/create) |
| `anthropic` | `QAVVI_ANTHROPIC_KEY` | [api.anthropic.com](https://platform.claude.com/docs/en/api/openai-sdk) |
| `gemini` | `QAVVI_GEMINI_KEY` | [generativelanguage.googleapis.com](https://ai.google.dev/gemini-api/docs/openai) |

Replace `MODEL_ID` with a text model your account supports at that endpoint. Choose one provider and model per process.

```sh
node cli/local-gateway.mjs serve --provider openai --model MODEL_ID
```

Add `--strict` to block any request where the local detector finds a match. Standard mode masks detected details such as email addresses. Both modes block detected credentials, private keys and long hexadecimal strings. Detection is best effort. Read the entire preview, including the system prompt and prior messages. If anything looks wrong, press Enter to cancel and edit the source in your app.

## Connect a trusted desktop app or script

| Setting | Value |
| --- | --- |
| OpenAI-compatible base URL | `http://127.0.0.1:4108/v1` |
| Client key | Contents of `~/.qavvi/gateway.key` without the final newline |
| Model | Copy the local ID printed at startup, such as `reviewed/openai/MODEL_ID` |
| Timeout | 110 seconds or more |
| Automatic retries | Off |

On macOS and Linux the gateway creates an owner-only local key. Alternatively supply `QAVVI_GATEWAY_LOCAL_KEY` as 32 random bytes encoded as 64 lowercase hex digits. Use a different secret from your confidential relay. Keep this port on loopback and avoid clients with cloud logging or synced credentials. The local client and terminal can see sensitive content, including anything the detector misses. Terminal scrollback may persist.

Your app can discover the configured local ID through `GET /v1/models`. Submit a text request to `POST /v1/chat/completions`. Each review shows the provider destination, count of masked occurrences and exact JSON body. Characters outside printable ASCII are escaped in the displayed and transmitted JSON. The bearer credential is sent separately in a header. Type the one-time code in the gateway terminal within 45 seconds to approve one call. The provider can charge you even if the reply fails validation or your client disconnects after approval.

Only [bounded text chat options](private-relay.md#api-and-limits) are accepted. Client headers, tools, images and external URLs for routing are excluded. OpenAI receives `store: false` and `max_completion_tokens`. Other destinations receive `max_tokens`. Per-model compatibility and provider policies vary. Streaming clients receive a buffered answer. Placeholder labels stay masked in the reply.

- HTTP 422 means local review or policy blocked the call. No request was sent.
- HTTP 424 means there is no usable reply. An approved request might have been billed. No redirect, automatic resubmission or alternative model is attempted.
- HTTP 429 means a request is pending or the session cap was reached. Each valid chat attempt, including a declined review, counts toward the default limit of 10. Set `QAVVI_LOCAL_ATTEMPTS` to a number from 1 to 100 to change that limit. Use the provider’s own controls to limit spending.

## Verify a local receipt offline

Save the **signing fingerprint printed at startup** independently. Each restart creates a new signing key. Use the same local bearer key to download the path returned in the `X-Qavvi-Receipt` header, `/v1/receipts/{id}`, where `id` is the local completion ID. Up to four receipts stay in memory for five minutes or until shutdown.

```sh
node cli/local-gateway.mjs verify --receipt call.receipt.json --fingerprint HEX
```

To check the actual bytes too, append `--request approved.private.json` for the exact outgoing JSON or `--answer reply.private.txt` for the exact UTF-8 assistant text. Save only the text itself with no surrounding JSON quotes or added newline. Keep these optional files private.

The [ML-DSA-65](https://csrc.nist.gov/pubs/fips/204/final) signature authenticates a record made by the local gateway. It covers the configured provider and model, local completion ID, review time, strict setting, redaction count and SHA-256 digests of the approved JSON and returned answer text. The provider does not sign the record. It cannot establish which hardware ran the model, how the provider handled the request, or whether the local operator was honest. Metadata and hashes of predictable messages can reveal information. Share receipts only with intended recipients.
