import { Buffer } from "node:buffer";

export const transcriptionModel = Object.freeze({
  id: "qavvi/whisper-tiny-en",
  object: "model",
  owned_by: "local",
  type: "transcription",
});
const maxBytes = 1024 * 1024;
const bytesPerSecond = 32000;
const invalid = () => new TypeError("Invalid local transcription request.");
function requireValid(ok) {
  if (!ok) throw invalid();
}

/** Decode a 1 to 30 second mono 16 kHz signed PCM16 RIFF file locally.
 * @param {Uint8Array} bytes @returns {Float32Array} */
export function validateWav(bytes) {
  requireValid(
    bytes instanceof Uint8Array &&
      bytes.byteLength >= 44 &&
      bytes.byteLength <= maxBytes,
  );
  const wav = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (i) => wav.toString("latin1", i, i + 4);
  requireValid(
    tag(0) === "RIFF" &&
      wav.readUInt32LE(4) === wav.length - 8 &&
      tag(8) === "WAVE",
  );
  let format = false,
    pcm;
  let chunks = 0;
  for (let offset = 12; offset < wav.length; ) {
    requireValid(++chunks <= 64 && offset + 8 <= wav.length);
    const kind = tag(offset);
    const size = wav.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = start + size;
    offset = end + (size % 2);
    requireValid(offset <= wav.length);
    if (kind === "fmt ") {
      requireValid(
        !format &&
          (size === 16 || (size === 18 && wav.readUInt16LE(start + 16) === 0)),
      );
      requireValid(
        wav.readUInt16LE(start) === 1 &&
          wav.readUInt16LE(start + 2) === 1 &&
          wav.readUInt32LE(start + 4) === 16000 &&
          wav.readUInt32LE(start + 8) === bytesPerSecond &&
          wav.readUInt16LE(start + 12) === 2 &&
          wav.readUInt16LE(start + 14) === 16,
      );
      format = true;
    } else if (kind === "data") {
      requireValid(
        format &&
          !pcm &&
          size % 2 === 0 &&
          size >= bytesPerSecond &&
          size <= bytesPerSecond * 30,
      );
      pcm = wav.subarray(start, end);
    } else {
      // Skip bounded ancillary metadata only. In particular reject alternate
      // audio streams (LIST/wavl), extra RIFF containers and compressed data.
      requireValid(
        ["JUNK", "PAD ", "FLLR", "bext", "iXML"].includes(kind) ||
          (kind === "LIST" && size >= 4 && tag(start) === "INFO"),
      );
    }
  }
  requireValid(pcm);
  const samples = new Float32Array(pcm.length / 2);
  for (let i = 0; i < samples.length; i++)
    samples[i] = pcm.readInt16LE(i * 2) / 32768;
  return samples;
}

function checkSignal(signal) {
  if (signal?.aborted)
    throw new DOMException("Local transcription canceled.", "AbortError");
}

// Strictly limit the wire format before decoding. FormData would lose raw
// duplicate headers and could silently decode a transfer encoding.
function partName(header) {
  let disposition, mime;
  for (const line of header.split("\r\n")) {
    const field =
      /^(content-disposition|content-type):[ \t]*([^\x00-\x1f\x7f]+)$/i.exec(
        line,
      );
    requireValid(field);
    if (field[1].toLowerCase() === "content-disposition") {
      requireValid(!disposition);
      disposition = field[2];
    } else {
      requireValid(!mime);
      mime = field[2];
    }
  }
  // A filename is inert multipart metadata. Do not extract or use it.
  const match =
    /^form-data;[ \t]*name="([a-z_]+)"(;[ \t]*filename="[^"\\]{1,1024}")?$/i.exec(
      disposition,
    );
  requireValid(match);
  const name = match[1];
  if (name === "file") {
    requireValid(
      match[2] &&
        (!mime ||
          /^(?:audio\/(?:wav|wave|x-wav|vnd\.wave)|application\/octet-stream)$/i.test(
            mime,
          )),
    );
  } else {
    requireValid(
      !match[2] &&
        (!mime || /^text\/plain(?:;[ \t]*charset=utf-8)?$/i.test(mime)),
    );
  }
  return name;
}

const fields = new Map([
  ["model", transcriptionModel.id],
  ["language", "en"],
  ["response_format", "json"],
]);
function parse(body, boundary) {
  const marker = Buffer.from("\r\n--" + boundary);
  requireValid(body.subarray(0, marker.length - 2).equals(marker.subarray(2)));
  let offset = marker.length - 2;
  let file;
  const seen = new Set();
  while (body.toString("latin1", offset, offset + 2) === "\r\n") {
    requireValid(seen.size < 4);
    offset += 2;
    const split = body.indexOf("\r\n\r\n", offset);
    requireValid(split > offset && split - offset <= 2048);
    const name = partName(body.toString("latin1", offset, split));
    requireValid(!seen.has(name));
    seen.add(name);
    const start = split + 4;
    const end = body.indexOf(marker, start);
    requireValid(end > start);
    const value = body.subarray(start, end);
    if (name === "file") file = value;
    else
      requireValid(
        fields.has(name) && value.equals(Buffer.from(fields.get(name))),
      );
    offset = end + marker.length;
  }
  requireValid(
    file &&
      seen.has("model") &&
      body.length - offset <= 4 &&
      /^--(?:\r\n)?$/.test(body.toString("latin1", offset)),
  );
  return validateWav(file);
}

async function readAudio(req, signal) {
  const headers = req.headers;
  const type = headers["content-type"];
  requireValid(
    typeof type === "string" &&
      !("content-encoding" in headers) &&
      !("trailer" in headers),
  );
  for (const name of ["content-type", "content-length", "transfer-encoding"]) {
    requireValid((req.headersDistinct?.[name]?.length ?? 1) === 1);
  }
  const match =
    /^multipart\/form-data;[ \t]*boundary=(?:([a-z0-9'._+-]{1,70})|"([a-z0-9'()+_,.\/:=?-]{1,70})")$/i.exec(
      type,
    );
  requireValid(match);
  const length = headers["content-length"];
  const transfer = headers["transfer-encoding"];
  requireValid(
    transfer === undefined ||
      (length === undefined && /^chunked$/i.test(transfer)),
  );
  requireValid(
    length === undefined ||
      (typeof length === "string" &&
        /^[1-9]\d{0,6}$/.test(length) &&
        Number(length) <= maxBytes),
  );
  const buffer = Buffer.alloc(length === undefined ? maxBytes : Number(length));
  const abort = () => req.destroy?.();
  signal?.addEventListener("abort", abort, { once: true });
  try {
    let size = 0;
    const input = req.iterator?.({ destroyOnReturn: false }) ?? req;
    for await (const chunk of input) {
      checkSignal(signal);
      requireValid(
        chunk instanceof Uint8Array && chunk.length <= buffer.length - size,
      );
      buffer.set(chunk, size);
      size += chunk.length;
    }
    requireValid(
      !req.aborted &&
        !Object.keys(req.trailers ?? {}).length &&
        (length === undefined || size === buffer.length),
    );
    return parse(buffer.subarray(0, size), match[1] ?? match[2]);
  } finally {
    signal?.removeEventListener("abort", abort);
    buffer.fill(0);
  }
}

export async function transcriptionResponse(req, transcriber, signal) {
  checkSignal(signal);
  let samples;
  try {
    samples = await readAudio(req, signal);
  } catch {
    checkSignal(signal);
    throw invalid();
  }
  try {
    checkSignal(signal);
    const text = await transcriber.transcribe(samples, signal);
    checkSignal(signal);
    if (
      typeof text !== "string" ||
      text.length > 8192 ||
      !text.isWellFormed() ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)
    )
      throw Error();
    return { text };
  } catch {
    checkSignal(signal);
    throw Error("Local transcription failed.");
  } finally {
    samples.fill(0);
  }
}
