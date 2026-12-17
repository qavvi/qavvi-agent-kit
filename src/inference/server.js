import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { enrollDstack } from "../capsules/dstack.js";

function send(res, status, body = { error: "Confidential inference refused." }) {
  if (res.destroyed) return;
  res.writeHead(status, {
    "cache-control": "no-store",
    connection: "close",
    "content-type": "application/json",
    "x-content-type-options": "nosniff",
    ...(status === 429 ? { "retry-after": "6" } : {}),
  });
  res.end(JSON.stringify(body));
}

// A separate bounded budget prevents inference from exhausting the worker's
// one-use grants. No caller-provided client identifier is trusted.
function budget(max, interval) {
  let tokens = max;
  let last = performance.now();
  return () => {
    const now = performance.now();
    tokens = Math.min(max, tokens + (now - last) / interval);
    last = now;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}

// An enrollment-only process has no inference keys, model or chat routes.
export function createInferenceServer(inference, bearerHash) {
  if (typeof bearerHash !== "string" || !/^[a-f0-9]{64}$/.test(bearerHash))
    throw Error("Invalid inference bearer hash.");
  const expected = Buffer.from(bearerHash, "hex");
  const allowAttest = budget(6, 6000);
  const allowChat = budget(6, 6000);
  let pending = 0;
  let running = false;
  async function handle(req, res) {
    const isChat = req.url === "/inference/chat";
    if (inference ? (!isChat && req.url !== "/inference/attest") : req.url !== "/inference/enroll")
      return send(res, 404);
    if (req.method !== "POST") return send(res, 405);
    const authorization = req.headersDistinct.authorization;
    if (authorization?.length !== 1 ||
      !/^Bearer [0-9a-f]{64}$/.test(authorization[0]) ||
      !timingSafeEqual(expected, createHash("sha256").update(authorization[0].slice(7)).digest()))
      return send(res, 401);
    if (req.headers["transfer-encoding"] || !req.headers["content-length"])
      return send(res, 411);
    if (req.headers["content-encoding"] || req.headersDistinct["content-type"]?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers["content-type"]))
      return send(res, 415);
    const length = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(length) || length < 1 || length > (isChat ? 112 * 1024 : inference ? 96 : 160))
      return send(res, 413);
    if (pending >= 3 || running || !(isChat ? allowChat : allowAttest)()) return send(res, 429);
    pending++;
    if (isChat) running = true;
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
      const chunks = [];
      let size = 0;
      for await (const bytes of req) {
        if ((size += bytes.length) > length) return send(res, 413);
        chunks.push(bytes);
      }
      if (!req.complete || size !== length || res.destroyed) return send(res, 400);
      const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
      res.setTimeout(isChat ? 115000 : 15000);
      if (!inference) {
        if (!data || Object.keys(data).length !== 1 || !Object.hasOwn(data, "nonce"))
          return send(res, 400);
        return send(res, 200, await enrollDstack(data.nonce));
      }
      const result = isChat ? await inference.chat(data, controller.signal) : await inference.challenge(data);
      send(res, 200, result);
    } catch {
      send(res, isChat ? 400 : 503);
    } finally {
      pending--;
      if (isChat) running = false;
    }
  }
  const server = createServer({
    maxHeaderSize: 4096, headersTimeout: 3000, requestTimeout: 5000, connectionsCheckingInterval: 1000,
  }, (req, res) => {
    handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) send(res, 400);
      else res.destroy();
    });
  });
  server.maxConnections = 12;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(10000);
  server.on("checkContinue", (_, res) => send(res, 417));
  server.on("close", () => {
    expected.fill(0);
    inference?.close();
  });
  return server;
}
