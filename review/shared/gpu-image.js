import { getGpuModel } from "./gpu-models.js";

// Visual Guide's default. Only reviewed vision models accept inline JPEGs.
// No URL fetches, provider aliases or file IDs.
export const visionModel = "Qwen/Qwen3-VL-30B-A3B-Instruct";
export const maxJpegBytes = 40 * 1024;
export const maxImageSide = 1024;
export const maxFileBytes = 8 * 1024 * 1024;
const prefix = "data:image/jpeg;base64,";
const utf8 = new TextEncoder();

function invalid() {
  throw Error("Choose a valid JPEG or PNG image.");
}

// Read the dimensions before decoding user files. For the smaller canvas
// export, also remove APP/COM segments and reject trailing data. Only the
// browser's baseline, single-scan JPEG representation goes on the wire.
function jpeg(bytes, preview) {
  if (bytes[0] !== 255 || bytes[1] !== 216) invalid();
  const u16 = (i) => (bytes[i] << 8) | bytes[i + 1];
  let offset = 2;
  let width = 0,
    height = 0;
  const clean = [255, 216];
  while (offset + 4 < bytes.length) {
    if (bytes[offset++] !== 255) invalid();
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    const size = u16(offset);
    const end = offset + size;
    if (size < 2 || end > bytes.length) invalid();
    if (marker === 0xc0 || marker === 0xc2) {
      if (width || size < 11 || bytes[offset + 2] !== 8) invalid();
      height = u16(offset + 3);
      width = u16(offset + 5);
      if (!preview) return { width, height };
      if (
        marker !== 0xc0 ||
        !width ||
        !height ||
        Math.max(width, height) > maxImageSide
      )
        invalid();
    }
    if (marker === 0xda) {
      if (!width || size < 8 || end >= bytes.length - 2) invalid();
      for (let i = end; i < bytes.length - 2; i++) {
        if (bytes[i] !== 255) continue;
        const next = bytes[++i];
        if (next !== 0 && !(next >= 0xd0 && next <= 0xd7)) invalid();
      }
      if (u16(bytes.length - 2) !== 0xffd9) invalid();
      return {
        width,
        height,
        clean: Uint8Array.from(
          clean.concat(Array.from(bytes.subarray(offset - 2))),
        ),
      };
    }
    if (preview && !(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) {
      if (![0xc0, 0xc4, 0xdb, 0xdd].includes(marker)) invalid();
      for (let i = offset - 2; i < end; i++) clean.push(bytes[i]);
    }
    offset = end;
  }
  invalid();
}

export function checkImageSource(bytes, mime) {
  if (
    !(bytes instanceof Uint8Array) ||
    !bytes.length ||
    bytes.length > maxFileBytes
  )
    throw Error("Choose an image up to 8 MiB.");
  let width, height;
  if (mime === "image/png") {
    const signature = [
      137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82,
    ];
    if (bytes.length < 33 || !signature.every((b, i) => bytes[i] === b))
      invalid();
    const header = new DataView(
      bytes.buffer,
      bytes.byteOffset,
      bytes.byteLength,
    );
    width = header.getUint32(16);
    height = header.getUint32(20);
  } else if (mime === "image/jpeg") {
    ({ width, height } = jpeg(bytes, false));
  } else invalid();
  if (
    !width ||
    !height ||
    Math.max(width, height) > 8192 ||
    width * height > 16_000_000
  )
    throw Error(
      "Choose an image up to 16 megapixels and 8,192 pixels per side.",
    );
  return { width, height };
}

export function cleanPreview(url) {
  if (
    typeof url !== "string" ||
    !url.startsWith(prefix) ||
    url.length > prefix.length + 4 * Math.ceil(maxJpegBytes / 3)
  )
    invalid();
  let data;
  try {
    data = atob(url.slice(prefix.length));
  } catch {
    invalid();
  }
  if (data.length > maxJpegBytes) invalid();
  const { clean } = jpeg(
    Uint8Array.from(data, (c) => c.charCodeAt(0)),
    true,
  );
  return prefix + btoa(String.fromCharCode(...clean));
}

export function validateJpeg(value) {
  if (cleanPreview(value) !== value) invalid();
  return value;
}

/**
 * The exact SDK body. Rebuild from primitives before any async work to keep
 * message history, filenames, tool metadata and unrelated fields out.
 * @param {string} model
 * @param {{role:string,content:string}[]} messages
 * @param {number} maxTokens
 * @param {string} image
 */
export function imageRequest(model, messages, maxTokens, image) {
  if (
    !getGpuModel(model)?.vision ||
    !Array.isArray(messages) ||
    ![1, 2].includes(messages.length) ||
    !Number.isInteger(maxTokens) ||
    maxTokens < 1 ||
    maxTokens > 2048
  )
    throw Error("Choose a vision model for one image and one message.");
  const user = messages.at(-1);
  const system = messages.length === 2 ? messages[0] : undefined;
  if (
    user?.role !== "user" ||
    typeof user.content !== "string" ||
    !user.content.trim() ||
    (messages.length === 2 &&
      (system?.role !== "system" ||
        typeof system.content !== "string" ||
        !system.content.trim()))
  )
    throw Error("Start a new request with one question about the image.");
  if (
    user.content.length + (system?.content.length ?? 0) > 12000 ||
    utf8.encode(user.content).length > 4096
  )
    throw Error("Shorten your image question to 4 KiB or less.");
  /** @type {import("openai/resources/chat/completions").ChatCompletionCreateParamsNonStreaming} */
  const body = {
    model,
    messages: [
      ...(system
        ? [{ role: /** @type {const} */ ("system"), content: system.content }]
        : []),
      {
        role: "user",
        content: [
          { type: "text", text: user.content },
          { type: "image_url", image_url: { url: validateJpeg(image) } },
        ],
      },
    ],
    max_tokens: maxTokens,
    ...(getGpuModel(model)?.directAnswer
      ? { chat_template_kwargs: { enable_thinking: false } }
      : {}),
    stream: false,
  };
  // v4 adds 29 bytes before padding. A 65,536-byte frame fits the relay's
  // 131,216 hex-character cap, including the 72-byte encryption overhead.
  if (utf8.encode(JSON.stringify(body)).length > 65536 - 29)
    throw Error("Shorten the agent instructions or choose a smaller image.");
  return body;
}
