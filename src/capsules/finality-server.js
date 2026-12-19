// Read-only delivery of draft evidence. The consumer verifies a bundle against
// its own pins and target. An HTTP response alone cannot establish finality.
import { createHash, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { block, SIMD_0772 } from "./finality-core.js";
import { fields } from "./wire.js";

const host = "127.0.0.1";
const maxBytes = 64 * 1024 * 1024;
const digest = (text) => createHash("sha256").update(text, "ascii").digest();

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  const length = Buffer.byteLength(body);
  if (length > maxBytes) return reject(res, 413, "too-large");
  res.writeHead(status, {
    connection: "close",
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
    "content-length": length,
    "x-content-type-options": "nosniff",
    ...(status === 401 && { "www-authenticate": "Bearer" }),
    ...(status === 405 && { allow: "GET" }),
    ...(status === 429 && { "retry-after": "1" }),
  });
  res.end(body);
}

function reject(res, status, error = "refused") {
  return send(res, status, { error });
}

function diagnostics(observer) {
  const { lastVerified, missingEpoch, blockCount, voteCount, pendingVotes } =
    observer.status();
  return {
    proposal: SIMD_0772.proposal,
    revision: SIMD_0772.revision,
    draft: true,
    scope: "block-only",
    networkActivationVerified: false,
    transactionInclusionVerified: false,
    lastVerified,
    missingEpoch,
    blockCount,
    voteCount,
    pendingVotes,
  };
}

function serveBlock(observer, target, res) {
  const { state } = observer.inspectBlock(target);
  switch (state) {
    case "unseen":
      return reject(res, 404, state);
    case "collecting":
    case "waiting-for-epoch":
    case "different-block":
      return reject(res, 409, state);
    case "verified":
      break;
    default:
      return reject(res, 503, "unavailable");
  }

  const bundle = fields(observer.exportBundle(target), [
    "revision",
    "epochs",
    "proofs",
  ]);
  if (
    bundle.revision !== SIMD_0772.revision ||
    !Array.isArray(bundle.epochs) ||
    bundle.epochs.length < 2 ||
    !Array.isArray(bundle.proofs) ||
    !bundle.proofs.some(
      (row) => row.slot === target.slot && row.blockId === target.blockId,
    )
  )
    return reject(res, 503, "unavailable");

  // Avoid serializing an obviously oversized archive. Each base64 public key
  // occupies 1,752 bytes, excluding all other fields and JSON punctuation.
  let minimum = 0;
  for (const epoch of bundle.epochs) minimum += epoch.validators.length * 1752;
  for (const proof of bundle.proofs)
    for (const chunk of proof.chunks) minimum += chunk.length;
  if (minimum > maxBytes) return reject(res, 413, "too-large");
  return send(res, 200, bundle);
}

function handler(observer, expected) {
  // Single local reader budget. Never derive identity from forwarded headers.
  let remaining = 24,
    refreshed = performance.now(),
    inFlight = 0;
  return (req, res) => {
    try {
      const headers = req.headersDistinct;
      if (
        headers.host?.length !== 1 ||
        headers.host[0] !== host + ":" + req.socket.localPort ||
        headers.origin !== undefined
      )
        return reject(res, 403);
      const auth = headers.authorization;
      if (
        auth?.length !== 1 ||
        !/^Bearer [0-9a-f]{64}$/.test(auth[0]) ||
        !timingSafeEqual(digest(auth[0].slice(7)), expected)
      )
        return reject(res, 401);
      if (req.method !== "GET") return reject(res, 405);
      if (
        headers["transfer-encoding"] ||
        (headers["content-length"] && req.headers["content-length"] !== "0")
      )
        return reject(res, 400);

      const now = performance.now();
      remaining = Math.min(24, remaining + (now - refreshed) / 100);
      refreshed = now;
      if (remaining < 1) return reject(res, 429);
      remaining--;
      if (req.url === "/v1/finality/status")
        return send(res, 200, diagnostics(observer));

      // Match the raw request target. No URL normalization, aliases or queries.
      const match = /^\/v1\/finality\/blocks\/([^/]+)\/([^/]+)$/.exec(req.url);
      if (!match) return reject(res, 404);
      let target;
      try {
        target = block({ slot: match[1], blockId: match[2] });
      } catch {
        return reject(res, 400);
      }
      if (inFlight >= 2) return reject(res, 429);
      inFlight++;
      res.once("close", () => {
        inFlight--;
      });
      serveBlock(observer, target, res);
    } catch {
      // In particular a conflicting quorum halts all observer reads. Never
      // reuse a prior response or expose raw inputs or exceptions.
      if (!res.headersSent && !res.destroyed) reject(res, 503, "unavailable");
      else res.destroy();
    }
  };
}

export async function startFinalityServer({ observer, token, port = 0 }) {
  if (
    !observer ||
    !["status", "inspectBlock", "exportBundle"].every(
      (k) => typeof observer[k] === "function",
    )
  )
    throw Error("Expected a finality observer.");
  if (typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token))
    throw Error("Expected a 32-byte lowercase hex bearer.");
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw Error("Invalid finality server port.");

  const expected = digest(token);
  const server = createServer(
    {
      maxHeaderSize: 8192,
      headersTimeout: 3000,
      requestTimeout: 5000,
      connectionsCheckingInterval: 1000,
    },
    handler(observer, expected),
  );
  server.maxConnections = 16;
  server.maxRequestsPerSocket = 1;
  // Inspect every field within the byte limit, even duplicate auth/host fields.
  server.maxHeadersCount = 0;
  server.setTimeout(10000);
  server.on("checkContinue", (_, res) => reject(res, 417));
  server.on("checkExpectation", (_, res) => reject(res, 417));
  server.on("close", () => expected.fill(0));

  server.listen({ host, port, exclusive: true });
  await once(server, "listening");
  const baseURL = "http://" + host + ":" + server.address().port;
  let closing;
  return Object.freeze({
    baseURL,
    close() {
      closing ??= new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
      return closing;
    },
  });
}
