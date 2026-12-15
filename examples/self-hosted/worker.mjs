// Single-machine reference worker. It decrypts the request here, forwards
// the approved text to llama-server over loopback and seals its answer. The
// signature authenticates this key, not the host, model or execution.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:http";
import { isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createWorker,
  createOneTimeWorker,
  closeOneTimeWorker,
  makeManifest,
  openRequest,
  sealResponse,
} from "../../src/sealed.mjs";

const base = "/api/sealed/v1";
const origins = new Set([
  "https://qavvi.xyz",
  "https://chat.qavvi.xyz",
  "https://www.qavvi.xyz",
]);

function openReplayStore(filename, inMemory = false) {
  if (!inMemory && !isAbsolute(filename))
    throw Error(
      "Set QAVVI_REPLAY_FILE to an absolute path on persistent storage.",
    );
  const db = new DatabaseSync(inMemory ? ":memory:" : filename);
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

async function readBytes(stream, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.byteLength;
    if (size > limit) throw Error("Too large.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function parseJSON(bytes) {
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

// Fixed host and path. Never forward user headers, tools, redirects or
// model selection. Return only completed assistant text.
async function infer(port, model, { messages, max_tokens }, signal) {
  // Do not inherit a global fetch dispatcher or proxy the plaintext request.
  const body = JSON.stringify({
    model,
    messages,
    max_tokens: max_tokens ?? 1024,
    stream: false,
  });
  const response = await new Promise((resolve, reject) => {
    const req = request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/v1/chat/completions",
        method: "POST",
        agent: false,
        signal,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
        },
      },
      resolve,
    );
    req.once("error", reject);
    req.end(body);
  });
  if (
    response.statusCode !== 200 ||
    response.headers["content-encoding"] ||
    !/^application\/json(\s*;|$)/i.test(response.headers["content-type"] || "")
  ) {
    response.destroy();
    throw Error("Invalid model response.");
  }
  const data = parseJSON(await readBytes(response, 512 * 1024));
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

function checkConfig(model, llamaPort) {
  if (
    !Number.isInteger(llamaPort) ||
    llamaPort < 1 ||
    llamaPort > 65535 ||
    typeof model !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(model)
  )
    throw Error("Invalid QAVVI_MODEL or QAVVI_LLAMA_PORT.");
}

// Only the explicitly paired server accepts browser traffic. An origin on
// this list can ask for permission, but must separately prove possession of
// the fresh local capability on every non-preflight request.
function checkOrigin(req, res, model, fail) {
  const { headers: h, headersDistinct: distinct, socket } = req;
  const origin = h.origin;
  const preflight = req.method === "OPTIONS";
  // Node's fetch sets Sec-Fetch-Mode, but never Origin or Sec-Fetch-Site.
  // Local CLI callers authenticate using the same MAC, never by omission.
  const cli =
    origin === undefined &&
    !preflight &&
    h["sec-fetch-site"] === undefined &&
    h["sec-fetch-user"] === undefined &&
    h["sec-fetch-dest"] === undefined;
  if (
    socket.localAddress !== "127.0.0.1" ||
    socket.remoteAddress !== "127.0.0.1" ||
    distinct.host?.length !== 1 ||
    h.host !== "127.0.0.1:" + socket.localPort ||
    (!cli && (distinct.origin?.length !== 1 || !origins.has(origin))) ||
    h.cookie !== undefined ||
    h["proxy-authorization"] !== undefined
  )
    return fail(403, "origin_denied");

  res.setHeader("Vary", "Origin");
  if (!cli) res.setHeader("Access-Control-Allow-Origin", origin);
  const method = preflight ? h["access-control-request-method"] : req.method;
  if (method === "GET" && req.url.startsWith(base + "/manifest?")) {
    const params = new URL(req.url, "http://127.0.0.1").searchParams;
    if (
      params.size !== 1 ||
      params.get("model") !== model ||
      req.url.includes("#")
    )
      return fail(400, "invalid_request");
  } else if (method !== "POST" || req.url !== base + "/completions") {
    return fail(404, "not_found");
  }
  if (preflight) {
    const headers = (h["access-control-request-headers"] ?? "")
      .split(",")
      .map((s) => s.trim().toLowerCase());
    const privateNetwork = h["access-control-request-private-network"];
    if (
      !headers.includes("authorization") ||
      headers.some(
        (name) => name !== "authorization" && name !== "content-type",
      ) ||
      (privateNetwork !== undefined && privateNetwork !== "true")
    )
      return fail(403, "headers_denied");
    if (privateNetwork === "true")
      res.setHeader("Access-Control-Allow-Private-Network", "true");
    res.writeHead(204, {
      "Cache-Control": "no-store",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Allow-Methods": method,
      Vary: "Origin, Access-Control-Request-Method, Access-Control-Request-Headers, Access-Control-Request-Private-Network",
    });
    res.end();
    return;
  }
  if (
    distinct.authorization?.length !== 1 ||
    !/^Qavvi [0-9a-f]{64}\.[0-9a-f]{64}$/.test(h.authorization)
  )
    return fail(401, "pair_required");
  if (
    method === "GET" &&
    (h["transfer-encoding"] !== undefined ||
      Number(h["content-length"] ?? 0) !== 0)
  )
    return fail(400, "invalid_request");
  return true;
}

// Sign the original path and bytes, including any whitespace. Never send
// the pairing secret on the wire. Retain nonces until shutdown and refuse
// further requests when full rather than making older messages reusable.
function authenticate(req, token, nonces, fail, body = "") {
  const [nonce, tag] = req.headers.authorization.slice(6).split(".");
  const expected = createHmac("sha256", token)
    .update(["qavvi-pair-v1", nonce, req.method, req.url, ""].join("\n"))
    .update(body)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(tag, "hex")))
    return fail(401, "pair_required");
  if (nonces.has(nonce)) return fail(409, "replayed_request");
  if (nonces.size >= 8192) return fail(429, "pair_exhausted");
  nonces.add(nonce);
  return true;
}

export async function createLocalWorker({
  seed,
  model,
  llamaPort = 8080,
  replayFile,
}) {
  checkConfig(model, llamaPort);
  const worker = await createWorker(seed);
  return serve(worker, model, llamaPort, openReplayStore(replayFile));
}

export async function createPairedWorker({
  model = "qwen3-0.6b",
  llamaPort = 8080,
} = {}) {
  checkConfig(model, llamaPort);
  const seed = randomBytes(32);
  let worker;
  try {
    worker = await createOneTimeWorker(seed);
  } finally {
    seed.fill(0);
  }
  const token = randomBytes(32);
  // On restart the old key cannot be recovered. No prior manifest can
  // authenticate to the new process, so claims expire with the identity.
  const result = serve(
    worker,
    model,
    llamaPort,
    openReplayStore(null, true),
    token,
  );
  const pairing =
    "qavvi-pair-v1:" +
    worker.fingerprint +
    ":" +
    token.toString("hex") +
    ":" +
    model;
  Object.defineProperty(result, "pairing", { value: pairing });
  return result;
}

function serve(worker, model, llamaPort, replay, token) {
  const nonces = token && new Set();
  const mode = token ? "private-worker" : "self-hosted";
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
    if (token) {
      if (!checkOrigin(req, res, model, fail)) return;
    } else if (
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
      if (token && !authenticate(req, token, nonces, fail)) return;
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
        const bytes = await readBytes(req, 150 * 1024);
        if (token && !authenticate(req, token, nonces, fail, bytes)) return;
        const body = parseJSON(bytes);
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
      if (
        token &&
        opened.payload.messages.some(
          ({ content }) =>
            content.includes(token.toString("hex")) ||
            /qavvi-pair-v1:/i.test(content),
        )
      )
        return fail(400, "invalid_request");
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
  server.once("close", () => {
    if (token) {
      token.fill(0);
      nonces.clear();
      closeOneTimeWorker(worker);
    }
    replay.close();
  });
  return { server, fingerprint: worker.fingerprint };
}
