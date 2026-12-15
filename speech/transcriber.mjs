import { fork } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assets, readAsset } from "./assets.mjs";

const invalid =
  "Expected 1 to 30 seconds of finite mono 16 kHz Float32 PCM in [-1, 1].";
const unavailable =
  "Local transcription unavailable. Install dependencies and run npm run fetch in speech.";
const cancelled = () =>
  new DOMException("Transcription cancelled.", "AbortError");

// Present only the checked model bytes to the file-based loader. Neither
// extra files in the cache nor later changes to it influence this session.
async function stage(dir) {
  await mkdir(join(dir, "onnx"), { mode: 0o700 });
  for (const asset of assets) {
    await writeFile(join(dir, asset.path), await readAsset(asset), {
      flag: "wx",
      mode: 0o600,
    });
  }
}

// Isolate native runtime settings, network restrictions and all model logging
// from the relay. IPC transports samples only. No recordings are written.
function start(dir) {
  const child = fork(new URL("./worker.mjs", import.meta.url), [], {
    execArgv: [],
    env: {},
    serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  let active;
  let closed = false;
  const done = new Promise((resolve) => child.once("close", () => resolve()));
  function close() {
    if (!closed) {
      closed = true;
      const task = active;
      active = undefined;
      task?.reject(Error(unavailable));
      child.ref();
      child.channel?.ref();
      child.kill();
    }
    return done;
  }
  child.once("error", close);
  child.once("exit", close);
  child.on("message", (message) => {
    const task = active;
    if (!task) return;
    active = undefined;
    child.unref();
    child.channel?.unref();
    if (message.status === "ready" && task.setup) task.resolve();
    else if (
      message.status === "ok" &&
      !task.setup &&
      typeof message.text === "string"
    )
      task.resolve(message.text);
    else task.reject(Error("Local transcription failed."));
  });
  function run(message, setup = false) {
    child.ref();
    child.channel?.ref();
    const task = new Promise((resolve, reject) => {
      active = { resolve, reject, setup };
      child.send(message, (err) => {
        if (err) close();
      });
    });
    const timeout = setTimeout(close, 120000);
    return task.finally(() => clearTimeout(timeout));
  }
  const ready = run({ dir }, true);
  async function transcribe(samples, signal) {
    if (closed || active)
      throw Error("The local transcriber is unavailable or busy.");
    if (
      !(samples instanceof Float32Array) ||
      samples.length < 16000 ||
      samples.length > 480000
    )
      throw new TypeError(invalid);
    if (signal?.aborted) throw cancelled();
    // Copy just this view. Serializing the caller's buffer could include
    // unrelated samples or transfer a mutable shared region.
    const data = new Float32Array(samples);
    const stop = () => {
      if (child.connected)
        child.send({ stop: true }, (err) => {
          if (err) close();
        });
    };
    try {
      let peak = 0;
      for (const sample of data) {
        if (!Number.isFinite(sample) || Math.abs(sample) > 1)
          throw new TypeError(invalid);
        peak = Math.max(peak, Math.abs(sample));
      }
      // Skip digital silence before Whisper can decode unrelated words.
      if (peak < 0.0001) return "";
      signal?.addEventListener("abort", stop, { once: true });
      return await run({ data });
    } finally {
      data.fill(0);
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) throw cancelled();
    }
  }
  return { ready, api: Object.freeze({ transcribe, close }) };
}

export async function openTranscriber() {
  let worker;
  try {
    const dir = await mkdtemp(join(tmpdir(), "qavvi-whisper-"));
    try {
      await stage(dir);
      worker = start(dir);
      await worker.ready;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    return worker.api;
  } catch {
    await worker?.api.close();
    throw Error(unavailable);
  }
}
