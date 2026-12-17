# Hybrid TLS to a confidential GLM worker

Use `qavvi-agent-kit/near-direct` from a trusted Node application running where the prompt originates. It connects directly to NEAR AI's GLM 5.3 Flash endpoint. The app can read the messages and the verified worker can read them for inference. Qavvi receives neither the request nor the credential on this path.

## Check the connection

Use the full Agent Kit with Node 24.22.1 and run `npm ci --ignore-scripts` in a reviewed checkout. This command sends a public challenge without an API key or inference call.

```sh
node examples/near-direct.mjs
```

The result includes the negotiated TLS group, the certificate public key fingerprint, the deployment hash and the model signing key. It describes this check only. Each call obtains fresh evidence. A runtime that cannot report the negotiated group will fail closed, even if OpenSSL supports the group.

## Send a message

Use an existing [NEAR Cloud key](https://cloud.near.ai/) authorized for direct inference. Pass it to the Node process through a secret manager. Keep the key out of browser code, logs and source control. This example sends one billable request. The equivalent command is `node examples/near-direct.mjs --chat`.

```js
import { createNearDirectClient } from "qavvi-agent-kit/near-direct";

const client = createNearDirectClient({
  apiKey: process.env.NEARAI_API_KEY,
  maxCalls: 1,
});
const reply = await client.chat({
  messages: [{ role: "user", content: "Reply with only the word moss." }],
  max_tokens: 128,
  temperature: 0,
});
// Use reply.text as untrusted text. Avoid logging private output.
```

The client sends full text inside the encrypted request. It supports non-streaming text and limits attempts to 1 to 100 per client. An unsuccessful attempt consumes a slot. A server might charge for work even if the client subsequently rejects the response. There is no automatic resend. A missing receipt, a different serving key on reconnect, or unrecognized worker measurements can prevent a verified reply.

## Connect a desktop app

Set `NEARAI_API_KEY` only for the relay process and run `npm run private:direct`. The default limit is one attempt. To permit up to five attempts in this process, run `npm run private:direct -- --limit 5`. Disable automatic retries in your client.

| Setting | Value |
| --- | --- |
| OpenAI-compatible base URL | `http://127.0.0.1:4110/v1` |
| Local bearer key | The contents of `~/.qavvi/near-direct.key` |
| Model | `z-ai/glm-5.3-flash` |

The local bearer key authorizes use of your NEAR credits within the attempt limit. Keep it on this device. Never paste your NEAR credential into the desktop app. This loopback relay rejects browser requests. It buffers streaming output until verification finishes. It keeps up to four verification summaries in memory for five minutes. Retrieve one with an authenticated GET to the path in the `X-Qavvi-Receipt` header. The summary contains a worker signature over ciphertext hashes and locally observed connection details. It does not independently attest the transport.

## Protection and trust boundaries

1. The client requires TLS 1.3 with the [X25519MLKEM768 hybrid group](https://nodejs.org/api/tls.html#tlscreatesecurecontextoptions). It verifies the negotiated group and ordinary certificate chain before sending HTTP data. This hybrid key exchange protects the connection against someone recording encrypted traffic to decrypt it later.
2. The client requests [direct model evidence](https://github.com/nearai/inference-proxy/blob/main/docs/e2ee.md) with a fresh nonce. It compares the verified quote's certificate public key fingerprint with the TLS peer. It checks the model signer, approved deployment and action history, current Intel TDX status, and NVIDIA GPU evidence. It rechecks the group and pinned fingerprint on each authenticated request. The direct endpoint is [experimental](https://github.com/nearai/inference-sdk/blob/main/examples/example-js/direct/chat-completions.ts). The client requires certificate binding explicitly because the upstream direct client disables it by default.
3. Inside this connection, [NEAR v4](https://github.com/nearai/inference-proxy/blob/main/docs/e2ee.md#version-4) encrypts the request and response with classical cryptography. The client verifies the provider's Ed25519 signature over both encrypted bodies before returning the response. The signature alone cannot prove which TLS group the caller used.

Hybrid protection applies to key exchange between this Node process and the attested endpoint. The certificate, hardware attestations and provider signatures rely on classical authentication. The checks depend on the provider protecting the attested TLS private key and on the behavior of the measured deployment. The deployment pins reflect observed measurements and do not constitute an independent source audit. NEAR can observe your IP, account, model, usage and timing. Public hardware verification also contacts external evidence services. If you run this client on a web server, any browser-to-server connection and server-side plaintext are outside this protection. The existing [shared confidential client](confidential-client.md) uses a different route.
