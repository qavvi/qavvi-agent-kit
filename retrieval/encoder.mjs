import { Worker } from "node:worker_threads";
import { assets, readAsset } from "./assets.mjs";

const invalid =
  "Expected 1 to 64 nonblank strings up to 2,000 characters and 256 tokens each, including special tokens.";
const unavailable =
  "Local MiniLM encoder unavailable. Install dependencies and run npm run fetch in retrieval.";
const failed = "Local embedding failed.";
const stopped = () =>
  new DOMException("Local embedding cancelled.", "AbortError");

export async function openEncoder() {
  let worker;
  try {
    const files = await Promise.all(assets.map(readAsset));
    worker = new Worker(new URL("./worker.mjs", import.meta.url), {
      workerData: files,
      transferList: files.map((file) => file.buffer),
      env: {},
      execArgv: [],
    });
  } catch {
    throw Error(unavailable);
  }

  let pending, closed;
  function close() {
    if (!closed) {
      const task = pending;
      pending = undefined;
      task?.reject(Error(failed));
      closed = worker.terminate().then(() => {});
    }
    return closed;
  }
  // One active batch. A failed worker never forwards input or starts a retry.
  function wait() {
    worker.ref();
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
    });
  }
  worker.on("message", (msg) => {
    const task = pending;
    if (!task) return;
    pending = undefined;
    worker.unref();
    switch (msg.status) {
      case "ready":
        task.resolve();
        break;
      case "ok":
        task.resolve(msg.vectors);
        break;
      case "invalid":
        task.reject(new TypeError(invalid));
        break;
      case "cancelled":
        task.reject(stopped());
        break;
      default:
        task.reject(Error(failed));
        break;
    }
  });
  worker.on("error", close);
  worker.on("exit", close);
  try {
    await wait();
  } catch {
    await close();
    throw Error(unavailable);
  }

  async function embed(texts, signal) {
    if (closed || pending)
      throw Error("The local encoder is unavailable or busy.");
    if (!Array.isArray(texts) || texts.length < 1 || texts.length > 64)
      throw new TypeError(invalid);
    const inputs = [];
    for (const text of texts) {
      if (
        typeof text !== "string" ||
        text.length > 2000 ||
        !text.trim() ||
        /[\u0000\ud800-\udfff]/u.test(text)
      )
        throw new TypeError(invalid);
      inputs.push(text);
    }
    if (signal?.aborted) throw stopped();
    const cancelled = new Int32Array(new SharedArrayBuffer(4));
    const abort = () => Atomics.store(cancelled, 0, 1);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      worker.postMessage({ inputs, cancelled });
      const vectors = await wait();
      if (signal?.aborted) throw stopped();
      return vectors;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }
  return Object.freeze({ embed, close });
}
