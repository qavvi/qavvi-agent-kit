// Start your audio-enabled local relay first. Use its existing ~/.qavvi/relay.key
// or QAVVI_LOCAL_KEY. The output path must be new. No transcript goes to stdout.
// WAV input must be mono 16-bit PCM at 16 kHz, 1 to 30 seconds, up to 1 MiB.
// node examples/local-transcribe.mjs short.wav --out transcript.txt
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import http from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { validKey } from "../src/relay/key.mjs";
import { validateWav } from "../src/relay/transcription.mjs";

const endpoint = "http://127.0.0.1:4107/v1/audio/transcriptions";

function ownerOnly(stat) {
  return stat.uid === process.getuid() && (stat.mode & 0o077) === 0;
}

async function readBounded(path, limit, secret = false) {
  const file = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (
      !stat.isFile() ||
      !stat.size ||
      stat.size > limit ||
      (secret && (!ownerOnly(stat) || stat.nlink !== 1 || stat.size !== 65))
    )
      throw Error("Invalid local file.");
    const bytes = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await file.read(bytes);
    if (bytesRead !== stat.size) throw Error("File changed or incomplete.");
    return bytes.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

// Unlike appKey(), this client never initializes a relay or creates a key.
async function existingKey(env, home) {
  if (env.QAVVI_LOCAL_KEY !== undefined) {
    if (!validKey(env.QAVVI_LOCAL_KEY)) throw Error("Invalid local API key.");
    return env.QAVVI_LOCAL_KEY;
  }
  const dir = join(home, ".qavvi");
  const stat = await lstat(dir);
  if (!stat.isDirectory() || !ownerOnly(stat))
    throw Error("Unsafe key directory.");
  const bytes = await readBounded(join(dir, "relay.key"), 65, true);
  try {
    const key = bytes.toString("utf8", 0, 64);
    if (bytes[64] !== 10 || !validKey(key))
      throw Error("Invalid local API key.");
    return key;
  } finally {
    bytes.fill(0);
  }
}

async function localText(response) {
  const execution = response.headersDistinct["x-qavvi-execution"];
  if (
    response.statusCode !== 200 ||
    execution?.length !== 1 ||
    execution[0] !== "local" ||
    !/^application\/json(?:;|$)/i.test(response.headers["content-type"] ?? "")
  ) {
    response.destroy();
    throw Error("Expected local execution.");
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of response) {
    total += chunk.length;
    if (total > 65536) throw Error("Oversized transcript.");
    chunks.push(chunk);
  }
  const { text } = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  if (typeof text !== "string" || text.length > 8192 || !text.isWellFormed())
    throw Error("Invalid transcript.");
  return text;
}

// Rebuild a minimal WAV in the original buffer. Recording metadata can
// contain names, timestamps and even the source file path.
function audioOnly(bytes) {
  const samples = validateWav(bytes);
  try {
    const size = samples.length * 2;
    bytes.write("RIFF", 0);
    bytes.writeUInt32LE(size + 36, 4);
    bytes.write("WAVEfmt ", 8);
    bytes.writeUInt32LE(16, 16);
    bytes.writeUInt16LE(1, 20);
    bytes.writeUInt16LE(1, 22);
    bytes.writeUInt32LE(16000, 24);
    bytes.writeUInt32LE(32000, 28);
    bytes.writeUInt16LE(2, 32);
    bytes.writeUInt16LE(16, 34);
    bytes.write("data", 36);
    bytes.writeUInt32LE(size, 40);
    for (let i = 0; i < samples.length; i++)
      bytes.writeInt16LE(samples[i] * 32768, 44 + 2 * i);
    return bytes.subarray(0, 44 + size);
  } finally {
    samples.fill(0);
  }
}

async function send(bytes, key) {
  const form = new FormData();
  form.set("model", "qavvi/whisper-tiny-en");
  form.set("file", new Blob([bytes], { type: "audio/wav" }), "audio.wav");
  const body = new Response(form);
  const data = Buffer.from(await body.arrayBuffer());
  try {
    // A direct HTTP socket has no redirect handler or environment proxy.
    return await new Promise((resolve, reject) => {
      const req = http.request(
        endpoint,
        {
          method: "POST",
          agent: false,
          signal: AbortSignal.timeout(120000),
          headers: {
            Authorization: "Bearer " + key,
            "Content-Type": body.headers.get("content-type"),
            "Content-Length": data.byteLength,
          },
        },
        (response) => localText(response).then(resolve, reject),
      );
      req.on("error", reject);
      req.end(data);
    });
  } finally {
    data.fill(0);
  }
}

export async function transcribe(
  input,
  output,
  env = process.env,
  home = homedir(),
) {
  if (!process.getuid || !constants.O_NOFOLLOW)
    throw Error("Owner-only files required.");
  const existing = await lstat(output).catch((error) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (existing) throw Error("Choose a new output file.");
  const key = await existingKey(env, home);
  const bytes = await readBounded(input, 1024 * 1024);
  try {
    const text = await send(audioOnly(bytes), key);
    const file = await open(output, "wx", 0o600);
    try {
      await file.writeFile(text, "utf8");
    } finally {
      await file.close();
    }
  } finally {
    bytes.fill(0);
  }
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  const [input, flag, output] = process.argv.slice(2);
  if (!input || !output || flag !== "--out" || process.argv.length !== 5) {
    console.error(
      "Usage: node examples/local-transcribe.mjs input.wav --out new.txt",
    );
    process.exitCode = 2;
  } else {
    try {
      await transcribe(input, output);
      console.error("Transcript saved to a new owner-only file.");
    } catch {
      console.error(
        "Transcription failed. Check your local relay, key permissions, WAV format and new output path.",
      );
      process.exitCode = 1;
    }
  }
}
