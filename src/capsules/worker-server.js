import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { handleCapsuleRequest } from "./http.js";

function reject(res, status) {
  res.writeHead(status, {
    "cache-control": "no-store",
    connection: "close",
    "content-type": "application/json",
    ...(status === 401 && { "www-authenticate": "Bearer" }),
    ...(status === 405 && { allow: "POST" }),
    ...(status === 429 && { "retry-after": "6" }),
  });
  res.end('{"error":"Capsule request refused."}');
}

// One trust domain and a single bearer per process. Never key limits by a
// forwarded client address. Reserve a separate budget for finishing reviews.
function bucket() {
  const burst = 8;
  let tokens = burst;
  let updated = performance.now();
  return () => {
    const now = performance.now();
    tokens = Math.min(burst, tokens + (now - updated) / 6000);
    updated = now;
    if (tokens < 1) return false;
    tokens--;
    return true;
  };
}

export function createWorkerServer(worker, token) {
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token))
    throw Error("Invalid Capsule bearer.");
  const expected = Buffer.from("Bearer " + token);
  const routes = new Map([
    ["/capsules/attest", { max: 96, allow: bucket() }],
    ["/capsules/review", { max: 16 * 1024, allow: bucket() }],
  ]);
  let busy = 0;

  async function handle(req, res) {
    if (req.method !== "POST") return reject(res, 405);
    const route = routes.get(req.url);
    if (!route) return reject(res, 404);
    const authorization = req.headersDistinct.authorization;
    const candidate = Buffer.from(authorization?.[0] ?? "");
    if (
      authorization?.length !== 1 ||
      candidate.length !== expected.length ||
      !timingSafeEqual(candidate, expected)
    )
      return reject(res, 401);
    if (req.headers["transfer-encoding"] || !req.headers["content-length"])
      return reject(res, 411);
    if (
      req.headers["content-encoding"] ||
      req.headersDistinct["content-type"]?.length !== 1
    )
      return reject(res, 415);
    const length = Number(req.headers["content-length"]);
    if (!Number.isSafeInteger(length) || length < 1 || length > route.max)
      return reject(res, 413);
    if (busy >= 4 || !route.allow()) return reject(res, 429);

    busy++;
    try {
      const body = Buffer.alloc(length);
      let size = 0;
      for await (const chunk of req) {
        if (chunk.length > length - size) return reject(res, 413);
        size += chunk.copy(body, size);
      }
      if (!req.complete || size !== length || res.destroyed)
        return reject(res, 400);
      // Only the approved path, MIME type and bounded body reach the SDK.
      const request = new Request("http://127.0.0.1" + req.url, {
        method: "POST",
        headers: { "content-type": req.headers["content-type"] },
        body,
      });
      const response = await handleCapsuleRequest(worker, request);
      const bytes = Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, {
        ...Object.fromEntries(response.headers),
        connection: "close",
      });
      res.end(bytes);
    } finally {
      busy--;
    }
  }

  const server = createServer(
    {
      maxHeaderSize: 4096,
      headersTimeout: 3000,
      requestTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    (req, res) => {
      handle(req, res).catch(() => {
        if (!res.headersSent && !res.destroyed) reject(res, 400);
        else res.destroy();
      });
    },
  );
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  server.setTimeout(10000);
  server.on("checkContinue", (_, res) => reject(res, 417));
  server.on("close", () => expected.fill(0));
  return server;
}
