// Downloads happen only during boot, before a model is available. The
// disconnected runtime independently checks both hashes before loading them.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { pipeline } from "node:stream/promises";

export const artifacts = [
  {
    file: "llama.tgz",
    url: "https://github.com/ggml-org/llama.cpp/releases/download/b13302/llama-b13302-bin-ubuntu-x64.tar.gz",
    size: 24340839,
    sha: "ea57fdbf7ad55cfd091a32918b4975fff8e5eb4035df4e56d8020037981aead7",
  },
  {
    file: "qwen.gguf",
    url: "https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/50968a4468ef4233ed78cd7c3de230dd1d61a56b/Qwen3-0.6B-Q4_K_M.gguf",
    size: 396705472,
    sha: "ac2d97712095a558e31573f62f466a3f9d93990898b0ec79d7c974c1780d524a",
  },
];

async function download(target, signal) {
  let url = new URL(target);
  for (let i = 0; i < 5; i++) {
    if (url.protocol !== "https:" || url.username || url.password || url.port ||
      !(["github.com", "release-assets.githubusercontent.com", "huggingface.co", "hf.co"]
        .includes(url.hostname) || url.hostname.endsWith(".hf.co"))) break;
    const response = await fetch(url, { redirect: "manual", signal });
    if (response.status === 200 && response.body) return response.body;
    await response.body?.cancel();
    if (![301, 302, 303, 307, 308].includes(response.status) ||
      !response.headers.has("location")) break;
    url = new URL(response.headers.get("location"), url);
  }
  throw Error("Model download refused.");
}

// On ingress restart, a healthy sidecar may still be mapping the model.
// Reuse verified bytes instead of unlinking and duplicating a 397 MB mapping.
async function matches(path, size, sha) {
  const hash = createHash("sha256");
  let count = 0;
  try {
    for await (const chunk of createReadStream(path)) {
      if ((count += chunk.length) > size) return false;
      hash.update(chunk);
    }
    return count === size && hash.digest("hex") === sha;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

export async function prepareModel(directory = "/run/models") {
  for (const { file, url, size, sha } of artifacts) {
    const output = directory + "/" + file;
    const tmp = output + ".partial";
    await rm(tmp, { force: true });
    if (await matches(output, size, sha)) continue;
    await rm(output, { force: true });
    const hash = createHash("sha256");
    let count = 0;
    try {
      // A short response can fail verification before a path-based stream
      // opens its file. Finish opening it before cleanup can run.
      const handle = await open(tmp, "wx", 0o400);
      try {
        const body = await download(url, AbortSignal.timeout(240000));
        await pipeline(body, async function* verify(stream) {
          for await (const bytes of stream) {
            if ((count += bytes.length) > size) throw Error();
            hash.update(bytes);
            yield bytes;
          }
          if (count !== size || hash.digest("hex") !== sha) throw Error();
        }, handle.createWriteStream());
      } finally {
        await handle.close();
      }
      await rename(tmp, output);
    } catch {
      await rm(tmp, { force: true });
      throw Error("Could not verify model artifacts.");
    }
  }
}
