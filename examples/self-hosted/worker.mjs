// Single-machine reference worker. It decrypts the request here, forwards
// the approved text to llama-server over loopback and seals its answer. The
// signature authenticates this key, not the host, model or execution.
import { createServer } from "node:http";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createWorker,
  makeManifest,
  openRequest,
  sealResponse,
} from "../../src/sealed.mjs";

const base = "/api/sealed/v1";
const mode = "self-hosted";

function openReplayStore(filename) {
  if (!isAbsolute(filename))
    throw Error(
      "Set QAVVI_REPLAY_FILE to an absolute path on persistent storage.",
    );
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA busy_timeout = 2000;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS claims (id TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
    CREATE INDEX IF NOT EXISTS claims_expiry ON claims(expires_at);
  `);
  const gc = db.prepare("DELETE FROM claims WHERE expires_at < ?");
  const claim = db.prepare(
    "INSERT INTO claims(id, expires_at) VALUES(?, ?) ON CONFLICT(id) DO NOTHING",
  );
  return {
    consume(id, expiresAt) {
      const now = Date.now();
      gc.run(now - 60000);
      return expiresAt > now && claim.run(id, expiresAt).changes === 1;
    },
    close() {
      db.close();
    },
  };
}

function validInput(value) {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => k !== "messages" && k !== "max_tokens")
  )
    return false;
  const { messages, max_tokens } = value;
  return (
    (max_tokens === undefined ||
      (Number.isInteger(max_tokens) &&
        max_tokens >= 1 &&
        max_tokens <= 2048)) &&
    Array.isArray(messages) &&
    messages.length > 0 &&
    messages.length <= 17 &&
    messages.every(
      (m) =>
        ["user", "assistant", "system"].includes(m?.role) &&
        typeof m.content === "string" &&
        m.content.length > 0 &&
        Object.keys(m).length === 2,
    ) &&
    messages.reduce((total, m) => total + m.content.length, 0) <= 12000
  );
}

async function json(stream, limit) {
  let text = "",
    size = 0;
  const decode = new TextDecoder("utf-8", { fatal: true });
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) throw Error("Too large.");
    text += decode.decode(chunk, { stream: true });
  }
  return JSON.parse(text + decode.decode());
}

// Fixed host and path. Never forward user headers, tools, redirects or
// model selection. Return only completed assistant text.
async function infer(port, model, { messages, max_tokens }, signal) {
  const response = await fetch(
    "http://127.0.0.1:" + port + "/v1/chat/completions",
    {
      method: "POST",
      redirect: "error",
      signal,
      credentials: "omit",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: max_tokens ?? 1024,
        stream: false,
      }),
    },
  );
  if (
    !response.ok ||
    !/^application\/json(\s*;|$)/i.test(
      response.headers.get("content-type") || "",
    )
  ) {
    await response.body?.cancel();
    throw Error("Invalid model response.");
  }
  const data = await json(response.body, 512 * 1024);
  const choice = data?.choices?.[0];
  if (
    data?.error ||
    data?.model !== model ||
    !Array.isArray(data.choices) ||
    data.choices.length !== 1 ||
    choice?.index !== 0 ||
    choice?.message?.role !== "assistant" ||
    typeof choice.message.content !== "string" ||
    !choice.message.content.trim() ||
    choice.message.content.length > 32768 ||
    !["stop", "length"].includes(choice.finish_reason)
  )
    throw Error("Unexpected model response.");
  return {
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: choice.message.content },
        finish_reason: choice.finish_reason,
      },
    ],
  };
}

export async function createLocalWorker({
  seed,
  model,
  llamaPort = 8080,
  replayFile,
}) {
  if (
    !Number.isInteger(llamaPort) ||
    llamaPort < 1 ||
    llamaPort > 65535 ||
    typeof model !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)
  )
    throw Error("Invalid QAVVI_MODEL or QAVVI_LLAMA_PORT.");
  const worker = await createWorker(seed);
  const replay = openReplayStore(replayFile);
  let until = 0,
    reads = 0,
    writes = 0,
    running = 0;
  async function handle(req, res) {
    const send = (status, body) => {
      if (res.destroyed || res.writableEnded) return;
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store, no-transform",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(JSON.stringify(body));
    };
    const fail = (status, code) =>
      send(status, { error: { code, message: "Sealed request rejected." } });
    // This endpoint is for a local SDK, not untrusted browser pages.
    if (
      req.headers.origin !== undefined ||
      req.headers["sec-fetch-site"] !== undefined
    )
      return fail(403, "origin_denied");
    const now = Date.now();
    if (now >= until) {
      until = now + 60000;
      reads = writes = 0;
    }
    if (req.method === "GET") {
      if (++reads > 60) return fail(429, "rate_limited");
      const url = new URL(req.url, "http://127.0.0.1");
      if (url.pathname !== base + "/manifest") return fail(404, "not_found");
      if (
        url.search &&
        (url.searchParams.size !== 1 || url.searchParams.get("model") !== model)
      )
        return fail(400, "invalid_request");
      return send(200, await makeManifest(worker, { mode, model }));
    }
    if (req.method !== "POST" || req.url !== base + "/completions")
      return fail(404, "not_found");
    if (++writes > 12 || running >= 2) return fail(429, "rate_limited");
    if (
      !/^application\/json(\s*;|$)/i.test(req.headers["content-type"] || "") ||
      req.headers["content-encoding"]
    )
      return fail(400, "invalid_envelope");
    if (Number(req.headers["content-length"]) > 150 * 1024)
      return fail(413, "body_too_large");
    running++;
    try {
      let opened, failure;
      try {
        const body = await json(req, 150 * 1024);
        if (
          body?.manifest?.mode !== mode ||
          body.manifest.model !== model ||
          Object.keys(body).length !== 2
        )
          return fail(400, "invalid_envelope");
        opened = await openRequest(
          worker,
          body.manifest,
          body.request,
          (id, expiresAt) => {
            try {
              if (replay.consume(id, expiresAt)) return true;
              failure = [409, "replayed_request"];
            } catch {
              failure = [503, "replay_unavailable"];
            }
            return false;
          },
        );
      } catch {
        return fail(...(failure ?? [400, "invalid_envelope"]));
      }
      if (res.destroyed) return;
      if (!validInput(opened.payload)) return fail(400, "invalid_request");
      const canceled = new AbortController();
      res.once("close", () => canceled.abort());
      const deadline = AbortSignal.timeout(90000);
      try {
        const result = await infer(
          llamaPort,
          model,
          opened.payload,
          AbortSignal.any([deadline, canceled.signal]),
        );
        if (!res.destroyed)
          send(200, await sealResponse(opened.session, result));
      } catch {
        return deadline.aborted
          ? fail(504, "timeout")
          : fail(502, "upstream_error");
      }
    } finally {
      running--;
    }
  }
  const server = createServer(
    { headersTimeout: 10000, requestTimeout: 30000 },
    (req, res) => {
      handle(req, res).catch(() => {
        if (!res.headersSent) res.writeHead(503);
        res.end();
      });
    },
  );
  server.once("close", replay.close);
  return { server, fingerprint: worker.fingerprint };
}
