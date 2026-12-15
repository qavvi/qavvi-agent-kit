# Run a sealed worker with a local model

For browser chat, follow [Qavvi Direct](../../docs/private-worker.md). It runs a paired worker with a new identity each time it starts and a fresh encryption key for each request. Both routes use the model setup in step 1. Steps 2 to 4 below describe the separate `self-hosted` SDK example, which rejects browser traffic and keeps the same keys across restarts.

Use the [Qavvi SDK or CLI](../../docs/sealed-client.md) with a model on your own machine. The Node worker checks each encrypted request, claims its ID in SQLite, sends the decrypted text to a local llama.cpp process, then encrypts and signs the reply. It has no hosted model fallback.

**Who can read the text?** The client, worker, local model process and anyone with control of those environments. The worker signature authenticates the pinned key and hashes of the encrypted exchange. It cannot establish hardware isolation, software integrity, model identity or the accuracy of the answer. See the [wire protocol](../../docs/sealed-protocol.md).

## 1. Start a model

Use a current Node.js 22 LTS release with built-in SQLite (22.13 or later) or Node.js 24 LTS. Run `npm ci` in the kit root. Install [llama-server](https://github.com/ggml-org/llama.cpp/blob/master/tools/server/README.md) and use a local GGUF model whose source and digest you trust. This example was tested with llama.cpp b13302 and [Qwen3 0.6B Q4_K_M](https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/tree/50968a4468ef4233ed78cd7c3de230dd1d61a56b).

Run these commands in a model directory outside your checkout. The download is about 397 MB.

```sh
curl -fLsS -o qwen.gguf https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/50968a4468ef4233ed78cd7c3de230dd1d61a56b/Qwen3-0.6B-Q4_K_M.gguf
echo 'ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a  qwen.gguf' | shasum -a 256 -c - &&
llama-server --model qwen.gguf --alias qwen3-0.6b \
  --host 127.0.0.1 --port 8080 --log-disable --no-webui \
  --ctx-size 8192 --parallel 1 --cache-ram 0 --reasoning off
```

## 2. Run the worker

Open another terminal in the kit root. For this local example, create the private seed once in your home directory. Use an OS secret manager for a persistent deployment. Keep the same seed and replay database across restarts.

```sh
umask 077
mkdir -p "$HOME/.qavvi/sealed"
if [ ! -e "$HOME/.qavvi/sealed/seed" ]; then
  openssl rand -hex 32 > "$HOME/.qavvi/sealed/seed"
fi
QAVVI_SEALED_SEED="$(cat "$HOME/.qavvi/sealed/seed")" \
QAVVI_MODEL=qwen3-0.6b \
QAVVI_REPLAY_FILE="$HOME/.qavvi/sealed/claims.sqlite" \
node examples/self-hosted/server.mjs
```

The worker prints a public signing key fingerprint and its loopback endpoint. `QAVVI_MODEL` must match the llama-server alias exactly. Use `PORT` to change the worker port and `QAVVI_LLAMA_PORT` for the local backend. Only the backend port is configurable. The worker always connects to `127.0.0.1`.

## 3. Test an altered request, a valid reply and replay protection

Open a third terminal in the kit root. Copy the public fingerprint from the trusted operator console. A pin taken from a network response or receipt alone cannot establish trust.

```sh
export QAVVI_TRUSTED_PIN='replace-with-the-64-character-public-fingerprint'
export QAVVI_MODEL=qwen3-0.6b
node examples/self-hosted/check.mjs
```

This check submits changed ciphertext, verifies that a valid reply decrypts and its signature checks out, then retries the exact same request. It expects HTTP 400, 200 and 409 in that order. If the check fails, inspect the configured key, model alias and server status before retrying.

## 4. Use the model and verify offline

```sh
printf '%s\n' '{"messages":[{"role":"user","content":"What color is a cloudless sky?"}],"max_tokens":80}' > sky.private.json
node bin/qavvi-sealed.mjs run sky.private.json \
  --base-url http://127.0.0.1:8787/api/sealed/v1 \
  --mode self-hosted --model "$QAVVI_MODEL" \
  --pin "$QAVVI_TRUSTED_PIN" --out sky.receipt.json
node bin/qavvi-sealed.mjs verify sky.receipt.json --pin "$QAVVI_TRUSTED_PIN"
```

The input file and terminal output contain plaintext. The receipt omits it. The CLI refuses to overwrite an existing receipt. Choose a fresh output path for another request.

## Operating limits

- This reference worker binds only to loopback, rejects browser origins and allows other local programs to submit requests. Use one trusted machine. For remote users, add authentication, TLS, request limits and operator controls. Keep the llama-server port private.
- The worker limits one process to 12 completion attempts and 60 manifest reads per minute, with two simultaneous completions and a 90-second model timeout. It accepts up to 17 text messages, 12,000 characters in total, and 2,048 requested output tokens. A local model may have a smaller context limit.
- The replay database records random IDs and expiry times. A failed inference still consumes its ID. Deleting the database or using different stores across replicas can allow replay. If the database is lost, rotate the key and securely distribute the new fingerprint before accepting traffic.
- A leaked master seed can expose captured traffic. Use unique secrets for each deployment and keep old public fingerprints for archived receipts. Avoid logging prompts and answers. Use `node --test tests/self-hosted.test.mjs` for local regression tests.
