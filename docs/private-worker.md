# Run Qavvi with a model you control

[Qavvi Direct](https://qavvi.xyz/direct) lets you send a message from your browser to a model running on your own machine. Your computer supplies the compute. You need no hosted model account or API key.

**Where your words go.** The browser encrypts the message for the paired worker. The worker decrypts it and passes the text over loopback to your local llama.cpp process. It encrypts the answer and signs a receipt. The browser verifies the exchange before displaying the reply. No Qavvi inference server handles the message. Each send is separate and includes only the current message. If the worker or verification fails, the request stops. There is no automatic switch to a hosted service.

**What you trust.** The browser, the code delivered by the site, your device, the worker and the model machine can all affect privacy. A malicious extension, modified client or compromised model host could read your text. The website can see the page visit. This route authenticates a worker key and provides no hardware attestation. The receipt cannot establish which software ran or whether an answer is correct.

## Start on one computer

The primary setup uses the same trusted Mac or Linux computer for the browser and the worker. Use Node.js 24.22.1, a trusted Agent Kit checkout and a local installation of llama.cpp.

1. Follow [Start a model](../examples/self-hosted/README.md#1-start-a-model) to download and check the Qwen3 file and launch `llama-server` on `127.0.0.1:8080`. Stop after that step. Keep the model running in its terminal.
2. In a second terminal, from the Agent Kit root, install the dependencies and start the browser worker.

   ```sh
   npm ci --ignore-scripts
   umask 077
   mkdir -p -m 700 "$HOME/.qavvi"
   QAVVI_MODEL=qwen3-0.6b node cli/private-worker.mjs --pair-file "$HOME/.qavvi/worker.pair"
   ```

   Use a private directory owned by your account, outside source control and cloud sync. The worker refuses to overwrite an existing file. If you already have a shared `.qavvi` directory, choose a new owner-only directory and provide its absolute path. The model alias must match llama.cpp. If its port differs, set `QAVVI_LLAMA_PORT` to that port.

3. Open [Direct](https://qavvi.xyz/direct) in a desktop browser. The [chat](https://chat.qavvi.xyz/direct) and [www](https://www.qavvi.xyz/direct) addresses also work. Click **Choose pairing file** and select `worker.pair`. On macOS, press Command + Shift + G in the picker and enter `~/.qavvi`. Grant local network access only to the expected site if prompted.
4. Compare the browser’s public signing fingerprint with the 64-character fingerprint in the worker terminal. Stop if any character differs. Send a short test message. Save the receipt and keep the terminal fingerprint separately to verify it later.

**Keep the pairing file secret.** It contains a credential that authorizes calls to the worker. Never paste it into chat, email it, put it in a URL or commit it. Stop the worker with Ctrl+C when finished. Normal shutdown removes the original file. Restarting creates a new identity and pairing secret, so pair again with the new file. Restart immediately if a file may have leaked. Close the browser tab and stop llama.cpp separately.

## Connect an OpenAI-compatible app

Follow steps 1 and 2 above. In a separate terminal on the app computer, run the relay from the kit directory. Replace the placeholder with the public fingerprint from the worker terminal. Obtain it independently of the pairing file.

```sh
npm run paired:serve -- --pair-file "$HOME/.qavvi/worker.pair" \
  --fingerprint REPLACE_WITH_64_LOWERCASE_HEX_CHARACTERS
```

| Client setting | Value |
| --- | --- |
| API base URL | `http://127.0.0.1:4109/v1` |
| API key | The local secret in `~/.qavvi/paired.key`, without its trailing newline |
| Model | Your worker alias, for example `qwen3-0.6b` |
| Interface | Chat Completions, automatic retries off, timeout at least 110 seconds |

Only configure a trusted local client. The client sends plain text over loopback to the local relay, which encrypts the request for the paired worker. The worker decrypts it and passes it to llama.cpp over its own loopback connection. Anyone controlling either machine could read the text. A third-party app might also send its own telemetry. Never give the app the worker pairing file or a hosted provider key.

This example uses the OpenAI JavaScript SDK with Node.js 24.22.1 or later. The base URL points to the local relay. The SDK sends no request to OpenAI. In your own Node.js project, install the SDK with `npm install openai`. Save the example as `ask.mjs` and run `node ask.mjs` while the worker and relay are running. It uses one attempt and prints the answer and local receipt path.

```js
import OpenAI from "openai";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";

const ai = new OpenAI({
  baseURL: "http://127.0.0.1:4109/v1",
  apiKey: (await readFile(homedir() + "/.qavvi/paired.key", "utf8")).trim(),
  maxRetries: 0,
  timeout: 110000,
});
const { data, response } = await ai.chat.completions.create({
  model: "qwen3-0.6b",
  messages: [{role: "user", content: "What is 7 times 8?"}],
}).withResponse();
const receiptPath = response.headers.get("x-qavvi-receipt");
const answer = data.choices[0].message.content;
console.log(answer);
console.log("Receipt path", receiptPath);
```

The relay accepts one request at a time and up to ten attempts per session. Include the conversation context on each call, up to 17 system, user and assistant text messages totaling 12,000 characters. The output cap defaults to 1,024 tokens and can be set from 1 to 2,048 using `max_tokens` or `max_completion_tokens`. Streaming clients receive a buffered reply after verification. Tool calls, images and sampling parameters are unsupported. The relay offers only the paired model. A failed check stops the call.

Use the same local key to fetch the receipt from the relay at the returned path, for example `GET /v1/receipts/chatcmpl-...` on port 4109. The last four receipts stay in memory for up to five minutes, until the relay exits. Verify the downloaded JSON with the worker fingerprint as described below. Stop the relay with Ctrl+C when done.

## Use a script

With the worker running, put one question in a private UTF-8 file. From the kit directory, run

```sh
node cli/paired-call.mjs --pair-file "$HOME/.qavvi/worker.pair" --input message.txt --out receipt.json
```

The command prints the verified answer to standard output and writes the receipt to a new file. Protect the input file and terminal output. The command treats the private pairing file as its source of trust. It makes one attempt and exits with an error if verification fails.

An app can use the same client directly. Load the pairing file from private storage. Supply the expected fingerprint from a separate trusted source, such as the worker terminal.

```js
import { pairWorker } from "./shared/paired-client.js";

export async function infer(pairingText, expectedFingerprint, message) {
  const worker = await pairWorker(pairingText);
  try {
    if (worker.fingerprint !== expectedFingerprint) throw Error("Unknown worker");
    const { answer, evidence } = await worker.ask(message);
    return { answer, evidence };
  } finally {
    worker.disconnect();
  }
}
```

Treat the answer as untrusted model output. Never send the pairing file to a remote server or include it in app logs.

## Check a receipt offline

Use the public signing fingerprint printed at startup on the trusted model machine for that run. A fingerprint taken solely from the receipt cannot identify your worker. After installing the dependencies, you can disconnect and run the following from the kit root. Replace the example filename and public fingerprint.

```sh
node bin/qavvi-sealed.mjs verify receipt.json \
  --mode private-worker --model qwen3-0.6b \
  --pin PUBLIC_FINGERPRINT_FROM_THIS_RUN
```

A successful check authenticates the signed hashes of the encrypted request and reply. The receipt excludes the plaintext and pairing secret. It contains the model alias, worker public keys, timing and exchange identifiers. Anyone with two receipts can tell if they share a signing key.

## Use another trusted computer

The same-machine setup above is the tested path. If you already administer a second trusted computer, you can run llama.cpp and the worker there instead. Transfer the pairing file privately over an authenticated, encrypted channel to an owner-only location on the browser machine. Verify the remote machine’s identity separately. Keep the original file private on the model machine.

Use a private tunnel that listens only on the browser computer’s loopback address and forwards only the worker port to loopback on the model machine. For example, with an existing trusted SSH host alias named `model-machine`, run this on the browser computer.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:8789:127.0.0.1:8789 model-machine
```

Keep the tunnel open during use. Leave both servers bound to loopback. Never expose either port to the internet, forward the llama.cpp port or allow other devices to connect to the local listener. Pair through Direct as above. When finished, stop the remote worker, close the tunnel and remove the local copy of the pairing file. The remote host and its administrators can read decrypted text.

See the [sealed protocol](sealed-protocol.md#private-worker-pairing) for key lifetimes, replay checks and security limits.
