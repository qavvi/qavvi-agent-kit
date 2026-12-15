# Search documents on your machine

The optional local encoder turns short passages into 384 numbers. Search uses cosine similarity to put related passages first. A desktop app can send text to this relay on the same machine. The relay runs MiniLM on the CPU and returns vectors or ranked indices without sending the passages to Qavvi.

## Install and start

Use a trusted checkout on Node.js 24.22.1 or newer. From the kit root run these commands.

```sh
npm ci --ignore-scripts
npm ci --ignore-scripts --prefix retrieval
npm run fetch --prefix retrieval
npm test --prefix retrieval
npm run private:serve -- --local-only
```

The explicit fetch step contacts Hugging Face for about 24 MB of [MiniLM model and tokenizer files](https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/751bff37182d3f1213fa05d7196b954e230abad9). The installer and loader check the exact revision, sizes and SHA-256 digests in [assets.mjs](../retrieval/assets.mjs). Model files live in `~/.cache/qavvi/all-MiniLM-L6-v2/`. The worker disables fetch during initialization and processing. Missing or corrupt files prevent startup. After setup the local-only server works offline.

Use the [local relay key](private-relay.md) in your desktop app. The server binds to `127.0.0.1:4107` and rejects unauthenticated requests and browser origins. For chat alongside local retrieval, use `npm run private:serve -- --with-retrieval` instead. Only explicitly requested hosted chat calls use the confidential provider or count against the relay's hosted attempt limit. Starting the relay without flags leaves both retrieval routes off.

## Try the two endpoints

Run this example in a separate terminal with Node.js. It prints only the number of dimensions and the best document index. Never place a key in a web page or URL.

```js
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
const key = process.env.QAVVI_LOCAL_KEY ??
  (await readFile(join(homedir(), ".qavvi", "relay.key"), "utf8")).trim();
async function local(route, body) {
  const response = await fetch("http://127.0.0.1:4107/v1/" + route, {
    method: "POST",
    redirect: "error",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  if (!response.ok || response.headers.get("x-qavvi-execution") !== "local")
    throw Error("Local retrieval unavailable");
  return response.json();
}
const documents = ["The courier delivered a parcel.", "The team won its soccer match."];
const vectors = await local("embeddings", {model: "qavvi/minilm-l6-v2", input: documents});
const ranked = await local("rerank", {
  model: "qavvi/minilm-l6-v2-rerank", query: "Who won the football game?", documents, top_n: 1
});
console.log(vectors.data[0].embedding.length, ranked.results[0].index);
```

- **POST /v1/embeddings** accepts a string or up to 16 strings as `input`. Each normalized embedding contains 384 numbers. Optional `encoding_format` accepts `float` or `base64` (little-endian float32). The response omits token billing.
- **POST /v1/rerank** takes a query and up to 15 document strings. Use `top_n` to limit matches. Results contain the original zero-based index and cosine similarity from -1 to 1. Ties preserve input order. Reranking uses the same encoder as embeddings.
- Each string must fit 2,000 UTF-16 units and 256 tokenizer positions including special tokens. Split longer inputs into passages. The whole request must fit 96 KiB. The server allows one active request at a time.
- The service keeps no document index. An app can store or log vectors and input text. Treat both as sensitive. Similarity scores do not establish accuracy. These local operations return no GPU receipts or hardware attestations.
