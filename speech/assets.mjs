import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

// https://huggingface.co/Xenova/whisper-tiny.en (Apache-2.0).
// The installer and offline loader check the same exact bytes.
export const revision = "79fb389fc764e7c395bd330e9531d9d32ada7049";
export const cache = join(
  homedir(),
  ".cache",
  "qavvi",
  "whisper-tiny.en",
  revision,
);
export const assets = Object.freeze(
  [
    {
      path: "config.json",
      size: 2202,
      digest:
        "37a1073be00d19118c06557896c7c148598f4d8277edc0f5bc07c9f5554839f1",
    },
    {
      path: "generation_config.json",
      size: 1590,
      digest:
        "132c95ba9db45f4498f2eab3fea7c1d6a174005010f8f6b7d20cfd5e9795996b",
    },
    {
      path: "preprocessor_config.json",
      size: 339,
      digest:
        "a6a76d28c93edb273669eb9e0b0636a2bddbb1272c3261e47b7ca6dfdbac1b8d",
    },
    {
      path: "tokenizer.json",
      size: 2128494,
      digest:
        "c6ee8f089220a5b1188f6426456772572671c6141ae007eecb83c6a8349f5deb",
    },
    {
      path: "tokenizer_config.json",
      size: 835,
      digest:
        "e082c1ad251541bf277967a703252cddd4bb37a71a43737e03d050c22ec08238",
    },
    {
      path: "onnx/encoder_model_quantized.onnx",
      size: 10124913,
      digest:
        "8cc3c6f8563d1b3fbd2c5af9f64c2bed8b020bc593c402d1ef53b9f08fbf1b90",
    },
    {
      path: "onnx/decoder_model_merged_quantized.onnx",
      size: 30727382,
      digest:
        "dbb2e063b7fbc41d9803b9698f93ecb035c50cbb3fb87b56cb131e4a5eb99059",
    },
  ].map(Object.freeze),
);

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
