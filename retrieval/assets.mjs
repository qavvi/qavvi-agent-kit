import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// https://huggingface.co/Xenova/all-MiniLM-L6-v2 (Apache-2.0).
// The installer and offline loader check the same exact bytes.
export const revision = "751bff37182d3f1213fa05d7196b954e230abad9";
export const cache = join(
  homedir(),
  ".cache",
  "qavvi",
  "all-MiniLM-L6-v2",
  revision,
);
export const assets = Object.freeze([
  Object.freeze({
    path: "onnx/model_quantized.onnx",
    size: 22972370,
    digest: "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1",
  }),
  Object.freeze({
    path: "tokenizer.json",
    size: 711661,
    digest: "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
  }),
  Object.freeze({
    path: "tokenizer_config.json",
    size: 366,
    digest: "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  }),
]);

export function verifyAsset(asset, bytes) {
  if (
    bytes.length !== asset.size ||
    createHash("sha256").update(bytes).digest("hex") !== asset.digest
  )
    throw Error("The local model did not match the pinned digest.");
  return bytes;
}

export async function readAsset(asset) {
  const file = await open(
    join(cache, asset.path),
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== asset.size)
      throw Error("Unexpected model file.");
    const bytes = new Uint8Array(asset.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(
        bytes,
        offset,
        bytes.length - offset,
      );
      if (!bytesRead) throw Error("Incomplete model file.");
      offset += bytesRead;
    }
    if ((await file.stat()).size !== asset.size)
      throw Error("Unexpected model length.");
    return verifyAsset(asset, bytes);
  } finally {
    await file.close();
  }
}
