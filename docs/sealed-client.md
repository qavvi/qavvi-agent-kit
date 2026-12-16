# Sealed inference from your application

The Qavvi Security Protocol (QSP) client encrypts one request to a pinned worker and checks a signed reply before returning any answer. You can also check a downloaded worker receipt offline. These commands use Node.js 22 or newer and the dependencies installed by `npm ci`.

**Decide who can read your text.** The Qavvi gateway worker decrypts accepted requests before forwarding messages to Vercel AI Gateway and the model provider. Providers may retain them. Redact sensitive details locally first. A self-hosted worker uses the backend configured by its operator. A signed receipt records a worker statement about an exchange. It cannot certify hardware, model execution or an answer’s accuracy.

## Check a signed worker receipt

Open [the request tester](https://qavvi.xyz/protect), choose a gateway model, run a request, then choose **Save receipt**. Verify the downloaded JSON offline from the kit directory.

```sh
node bin/qavvi-sealed.mjs verify /path/to/receipt.json
```

The receipt contains a signed record of the encrypted exchange. It omits the text and cannot recover it. You can also pass an expected `--mode` and `--model` to reject a valid receipt for a different route. See [private inference verification](private-inference.md#verify-a-downloaded-sealed-receipt).

## Run a hosted request

From the repository root, create `ticket.private.json` with only the fields you intend to send.

```json
{
  "messages": [
    {
      "role": "user",
      "content": "Write a bug title. Exporting an invoice on mobile creates a blank PDF."
    }
  ],
  "max_tokens": 96
}
```

Read the file, then send the request once.

```sh
node bin/qavvi-sealed.mjs run ticket.private.json \
  --model nvidia/nemotron-3.5-lightning-free \
  --out ticket.receipt.json

node bin/qavvi-sealed.mjs verify ticket.receipt.json
```

The first command prints a JSON completion to stdout. Treat stdout as sensitive. The second checks the receipt without contacting any service. It also accepts a worker receipt downloaded from Qavvi. Verification exits with a nonzero status for altered or untrusted records. The CLI reserves a new output file before sending and never overwrites an existing file. An unsuccessful run can leave an empty file. An error or timeout does not establish whether inference occurred.

Supported hosted model IDs are `nvidia/nemotron-3.5-lightning-free` and `recursive/flint-v1.1`, subject to availability and rate limits. Use 1 to 17 text messages with roles `system`, `user` or `assistant`, up to 12,000 UTF-16 code units total. Optional `max_tokens` ranges from 1 to 2,048. Responses are buffered until verified. The SDK never silently switches to a different model or an unencrypted route.

## JavaScript

```js
import { runSealed, verifyEvidence, QAVVI_WORKER_PIN } from './src/index.mjs';

const { payload, evidence } = await runSealed({
  model: 'recursive/flint-v1.1',
  messages: [{ role: 'user', content: 'Explain the difference between a queue and a stack.' }],
  max_tokens: 128,
  signal: AbortSignal.timeout(60_000)
});

const answer = payload.choices[0].message.content;
await verifyEvidence(evidence, QAVVI_WORKER_PIN);
```

The built-in SHA-256 fingerprint lives in [the SDK](../src/sealed-client.mjs). Validate the kit’s source independently before relying on that key. On rotation, confirm the replacement through a separate trusted channel before updating a pin. Keep old trusted pins separately for historical verification. Never trust a key solely because it appears in a receipt.

## Use your own worker

Configure a compatible server and independently confirm its worker fingerprint. Replace the example model ID with the exact value configured on the worker. Only loopback hosts may use plain HTTP.

```sh
node bin/qavvi-sealed.mjs run ticket.private.json \
  --base-url http://127.0.0.1:8787/api/sealed/v1 \
  --mode self-hosted --model my-local-model \
  --pin "$WORKER_PIN" --out local.receipt.json

node bin/qavvi-sealed.mjs verify local.receipt.json --pin "$WORKER_PIN"
```

In JavaScript, supply the equivalent `baseURL`, `mode`, `model` and `pin` options to `runSealed`. Every custom base URL requires an explicit pin. This is a Qavvi sealed endpoint, so a generic OpenAI endpoint cannot replace the worker.

## Implementing a compatible worker

The SDK exports `createWorker`, `makeManifest`, `verifyManifest`, `sealRequest`, `openRequest`, `sealResponse`, `openResponse` and `verifyEvidence`. See the [wire protocol](sealed-protocol.md) and [tests](https://github.com/qavvi/qavvi-agent-kit/blob/main/tests/sealed.test.mjs). For each POST, enforce the worker’s own model and mode policy, supply an atomic durable replay claim shared by all instances, validate the decrypted message schema, and restrict backend access. Never accept a caller-supplied backend URL. Keep seed material out of source, logs and the browser.
