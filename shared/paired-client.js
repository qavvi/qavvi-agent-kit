// A pairing file fixes both the expected signing key and the model. Never
// derive a destination from the file or a server reply. No hosted fallback.
import { verifyManifest, sealRequest, openResponse } from "./sealed.js";

const origin = "http://127.0.0.1:8789";
const base = "/api/sealed/v1/";
const encoder = new TextEncoder();
const hex = (data) =>
  Array.from(new Uint8Array(data), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );

async function read(response, limit) {
  if (
    response.status !== 200 ||
    !/^application\/json(?:\s*;|$)/i.test(
      response.headers.get("content-type") || "",
    )
  ) {
    await response.body?.cancel();
    throw Error("Worker did not accept this request.");
  }
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let value = "",
    size = 0;
  for await (const part of response.body) {
    size += part.byteLength;
    if (size > limit) throw Error("Worker reply too large.");
    value += decoder.decode(part, { stream: true });
  }
  return JSON.parse(value + decoder.decode());
}

async function call(key, path, signal, envelope) {
  const method = envelope ? "POST" : "GET";
  const body = envelope ? JSON.stringify(envelope) : "";
  const nonce = hex(crypto.getRandomValues(new Uint8Array(32)));
  const mac = await crypto.subtle.sign(
    "HMAC",
    key,
    encoder.encode(["qavvi-pair-v1", nonce, method, path, body].join("\n")),
  );
  signal.throwIfAborted();
  const response = await fetch(origin + path, {
    method,
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: {
      Authorization: "Qavvi " + nonce + "." + hex(mac),
      ...(envelope ? { "Content-Type": "application/json" } : {}),
    },
    ...(envelope ? { body } : {}),
  });
  return read(response, envelope ? 384000 : 16384);
}

async function privateFile(text) {
  const match =
    typeof text === "string" &&
    text.length <= 300 &&
    /^qavvi-pair-v1:([a-f0-9]{64}):([a-f0-9]{64}):([a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127})$/.exec(
      text,
    );
  if (!match) throw Error("Invalid pairing file.");
  const raw = Uint8Array.from(match[2].match(/../g), (b) => parseInt(b, 16));
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      raw,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return { key, fingerprint: match[1], model: match[3] };
  } finally {
    raw.fill(0);
  }
}

export async function pairWorker(
  pairingText,
  signal = new AbortController().signal,
) {
  const { key, fingerprint, model } = await privateFile(pairingText);
  const lifetime = new AbortController();
  const used = new Set();
  let busy = false;
  async function issue(deadline) {
    const manifest = await call(
      key,
      base + "manifest?model=" + encodeURIComponent(model),
      deadline,
    );
    await verifyManifest(manifest, fingerprint);
    if (
      manifest.model !== model ||
      manifest.mode !== "private-worker" ||
      used.has(manifest.kemKey) ||
      used.size >= 4096
    )
      throw Error("Unexpected worker identity, mode or encryption key.");
    used.add(manifest.kemKey);
    deadline.throwIfAborted();
    return manifest;
  }
  let first = await issue(
    AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  );
  function disconnect() {
    lifetime.abort();
    first = undefined;
    used.clear();
  }
  function ask(text, signal, progress) {
    return complete(
      { messages: [{ role: "user", content: text }], max_tokens: 1024 },
      signal,
      progress,
    );
  }
  async function complete(
    input,
    signal = new AbortController().signal,
    progress = (_label) => {},
  ) {
    if (busy || lifetime.signal.aborted) throw Error("Unavailable session.");
    // Snapshot the caller's entire conversation before waiting for a new key.
    const { messages, max_tokens } = structuredClone(input);
    if (
      Object.keys(input).some((k) => k !== "messages" && k !== "max_tokens") ||
      !Number.isInteger(max_tokens) ||
      max_tokens < 1 ||
      max_tokens > 2048 ||
      !Array.isArray(messages) ||
      messages.length < 1 ||
      messages.length > 17 ||
      !messages.every(
        (m) =>
          m &&
          Object.keys(m).length === 2 &&
          ["system", "user", "assistant"].includes(m.role) &&
          typeof m.content === "string" &&
          m.content.trim() &&
          !/qavvi-pair-v1:|[0-9a-f]{64}|<\||[\p{Cs}\0]/iu.test(m.content),
      ) ||
      messages.reduce((size, m) => size + m.content.length, 0) > 12000
    )
      throw Error(
        "Shorten the question and remove secrets or model control tokens.",
      );
    busy = true;
    try {
      const deadline = AbortSignal.any([
        signal,
        lifetime.signal,
        AbortSignal.timeout(115000),
      ]);
      deadline.throwIfAborted();
      progress("Checking the worker key");
      const manifest =
        first && first.expiresAt > Date.now() + 15000
          ? first
          : await issue(deadline);
      first = undefined;
      progress("Encrypting on this device");
      const { request, session } = await sealRequest(manifest, fingerprint, {
        messages,
        max_tokens,
      });
      deadline.throwIfAborted();
      progress("Waiting for the encrypted reply");
      const reply = await call(key, base + "completions", deadline, {
        manifest,
        request,
      });
      progress("Checking the reply signature");
      const { payload, evidence } = await openResponse(session, reply);
      deadline.throwIfAborted();
      const choice = payload?.choices?.[0];
      const answer = choice?.message?.content;
      if (
        payload?.model !== model ||
        !Array.isArray(payload.choices) ||
        payload.choices.length !== 1 ||
        choice?.index !== 0 ||
        choice.message?.role !== "assistant" ||
        !["stop", "length"].includes(choice.finish_reason) ||
        typeof answer !== "string" ||
        !answer.trim() ||
        answer.length > 32768
      )
        throw Error("Invalid reply.");
      return { answer, finish: choice.finish_reason, evidence };
    } finally {
      busy = false;
    }
  }
  return Object.freeze({ model, fingerprint, ask, complete, disconnect });
}
