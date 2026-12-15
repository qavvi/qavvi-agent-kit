import { parentPort, workerData } from "node:worker_threads";

// Single-threaded local WASM. Disable fetch before loading the backend,
// including during initialization. Never accept a model URL or external data.
globalThis.fetch = () => {
  throw Error("Downloads are disabled in the encoder.");
};
const ort = await import("onnxruntime-web");
const { Tokenizer } = await import("@huggingface/tokenizers");
ort.env.wasm.numThreads = 1;
ort.env.logLevel = "fatal";
const [model, tokenizerFile, configFile] = workerData;
const json = (bytes) =>
  JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const tokenizer = new Tokenizer(json(tokenizerFile), json(configFile));
const session = await ort.InferenceSession.create(model, {
  executionProviders: ["wasm"],
});
const dim = 384;

// Single sequences never need padding. All attention positions, including
// CLS and SEP, participate in the MiniLM mean before L2 normalization.
async function encode(ids) {
  const n = ids.length;
  const tensor = (data) => new ort.Tensor("int64", data, [1, n]);
  const feeds = {
    input_ids: tensor(BigInt64Array.from(ids, BigInt)),
    attention_mask: tensor(new BigInt64Array(n).fill(1n)),
    token_type_ids: tensor(new BigInt64Array(n)),
  };
  let states;
  try {
    ({ last_hidden_state: states } = await session.run(feeds));
    if (
      states.type !== "float32" ||
      states.dims.join(",") !== [1, n, dim].join(",")
    )
      throw Error();
    const vector = new Float64Array(dim);
    const values = states.data;
    for (let i = 0; i < values.length; ++i) vector[i % dim] += values[i];
    for (let i = 0; i < dim; ++i) vector[i] /= n;
    const norm = Math.hypot(...vector);
    if (!Number.isFinite(norm) || norm === 0) throw Error();
    return Array.from(vector, (value) => value / norm);
  } finally {
    for (const value of Object.values(feeds)) value.dispose();
    states?.dispose();
  }
}

function send(status, vectors) {
  parentPort.postMessage({ status, vectors });
}
parentPort.on("message", async ({ inputs, cancelled }) => {
  try {
    const batch = [];
    for (const text of inputs) {
      if (Atomics.load(cancelled, 0)) return send("cancelled");
      const { ids } = tokenizer.encode(text, { add_special_tokens: true });
      if (ids.length <= 2 || ids.length > 256) return send("invalid");
      batch.push(ids);
    }
    const vectors = [];
    for (const ids of batch) {
      if (Atomics.load(cancelled, 0)) return send("cancelled");
      vectors.push(await encode(ids));
    }
    if (Atomics.load(cancelled, 0)) return send("cancelled");
    send("ok", vectors);
  } catch {
    send("failed");
  }
});
send("ready");
