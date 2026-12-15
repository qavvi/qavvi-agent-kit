import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { gpuModels, isGpuModel } from "../../review/shared/gpu-models.js";
import { validKey } from "./key.mjs";
import { confidentialChat } from "./confidential.mjs";

const host = "127.0.0.1";
const maxBody = 96 * 1024;
const tokens = z.number().int().min(1).max(2048).optional();
const chat = z
  .strictObject({
    model: z.string().refine(isGpuModel),
    messages: z
      .array(
        z.strictObject({
          role: z.enum(["system", "user", "assistant"]),
          content: z.string().refine((text) => text.trim().length > 0),
        }),
      )
      .min(1)
      .max(17),
    max_tokens: tokens,
    max_completion_tokens: tokens,
    n: z.literal(1).optional(),
    store: z.literal(false).optional(),
    stream: z.boolean().optional(),
    stream_options: z
      .strictObject({ include_usage: z.boolean().optional() })
      .optional(),
    temperature: z.number().min(0).max(2).optional(),
    top_p: z.number().min(0).max(1).optional(),
  })
  .refine(
    (body) =>
      !(body.max_tokens && body.max_completion_tokens) &&
      (!body.stream_options || body.stream) &&
      body.messages.reduce((sum, message) => sum + message.content.length, 0) <=
        12000,
  );

async function parse(req) {
  if (
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
      req.headers["content-type"] ?? "",
    ) ||
    req.headers["content-encoding"] ||
    Number(req.headers["content-length"]) > maxBody
  )
    return;
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    if ((size += chunk.length) > maxBody) return;
    chunks.push(chunk);
  }
  const body = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
  );
  return chat.safeParse(body).data;
}

function json(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(value));
}
function error(res, status, code, message) {
  return json(res, status, { error: { message, type: code, code } });
}
function answer(res, id, request, result) {
  const { text, finish, usage } = result;
  const base = {
    id,
    model: request.model,
    created: Math.floor(Date.now() / 1000),
  };
  res.setHeader("X-Qavvi-Receipt", "/v1/receipts/" + id);
  if (!request.stream) {
    return json(res, 200, {
      ...base,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: finish,
        },
      ],
      usage,
    });
  }
  // Clients that require streaming receive a buffered SSE reply. Never emit
  // an unverified token, including to show progress while a signature is pending.
  const chunk = (choices, usage) =>
    "data: " +
    JSON.stringify({
      ...base,
      object: "chat.completion.chunk",
      choices,
      usage,
    }) +
    "\n\n";
  const include = request.stream_options?.include_usage;
  res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8" });
  res.end(
    chunk(
      [
        {
          index: 0,
          delta: { role: "assistant", content: text },
          finish_reason: null,
        },
      ],
      include ? null : undefined,
    ) +
      chunk(
        [{ index: 0, delta: {}, finish_reason: finish }],
        include ? null : undefined,
      ) +
      (include && usage ? chunk([], usage) : "") +
      "data: [DONE]\n\n",
  );
}

export async function startRelay({
  key,
  port = 4107,
  limit = 10,
  complete = confidentialChat,
}) {
  if (
    !validKey(key) ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw Error("Invalid relay settings.");
  const expected = Buffer.from("Bearer " + key);
  const receipts = new Map();
  let pending = false;
  let remaining = limit;
  const server = createServer(
    {
      maxHeaderSize: 16384,
      headersTimeout: 8000,
      requestTimeout: 15000,
      connectionsCheckingInterval: 2000,
      requireHostHeader: true,
    },
    async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Connection", "close");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("X-Should-Retry", "false");
      const headers = req.headersDistinct;
      const address = server.address();
      if (
        req.socket.remoteAddress !== host ||
        !address ||
        headers.host?.length !== 1 ||
        headers.host[0] !== host + ":" + address.port ||
        headers.origin ||
        headers.referer ||
        headers["sec-fetch-site"] ||
        headers.cookie
      ) {
        return error(res, 403, "local_only", "Use a local non-browser client.");
      }
      const auth = Buffer.from(headers.authorization?.[0] ?? "");
      if (
        headers.authorization?.length !== 1 ||
        auth.length !== expected.length ||
        !timingSafeEqual(auth, expected)
      ) {
        return error(
          res,
          401,
          "invalid_api_key",
          "A local Qavvi key is required.",
        );
      }

      if (req.method === "GET" && req.url === "/v1/models") {
        return json(res, 200, {
          object: "list",
          data: gpuModels.map(({ id }) => ({
            id,
            object: "model",
            created: 0,
            owned_by: "qavvi",
          })),
        });
      }
      const id = /^\/v1\/receipts\/(chatcmpl-[a-f0-9]{32})$/.exec(req.url)?.[1];
      if (req.method === "GET" && id && receipts.has(id))
        return json(res, 200, receipts.get(id));
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        return error(res, 404, "not_found", "No such local route.");
      }
      const body = await parse(req).catch(() => undefined);
      if (!body || body.messages.some((m) => m.content.includes(key)))
        return error(
          res,
          400,
          "invalid_request_error",
          "Expected a supported model and text messages. Check options and limits.",
        );
      if (pending || !remaining)
        return error(
          res,
          429,
          "rate_limit_exceeded",
          pending
            ? "One local request is already running."
            : "Local session attempt limit reached.",
        );
      pending = true;
      remaining--;
      const cancel = new AbortController();
      res.once("close", () => cancel.abort());
      const signal = AbortSignal.any([
        cancel.signal,
        AbortSignal.timeout(100000),
      ]);
      try {
        const result = await complete(
          {
            model: body.model,
            messages: body.messages,
            max_tokens: body.max_tokens ?? body.max_completion_tokens ?? 1024,
            temperature: body.temperature,
            top_p: body.top_p,
          },
          signal,
        );
        signal.throwIfAborted();
        const id = "chatcmpl-" + randomBytes(16).toString("hex");
        if (receipts.size >= 4) receipts.delete(receipts.keys().next().value);
        receipts.set(id, result.receipt);
        setTimeout(() => receipts.delete(id), 5 * 60000).unref();
        answer(res, id, body, result);
      } catch {
        // 424 avoids typical client retries on 5xx. A dispatch can consume quota
        // even if verification or delivery of the answer fails.
        if (!res.destroyed && !res.headersSent)
          error(
            res,
            424,
            "verification_failed",
            "No verified reply. Check capacity or hardware verification before making another request.",
          );
      } finally {
        pending = false;
      }
    },
  );
  server.maxConnections = 16;
  server.on("clientError", (_error, socket) => socket.destroy());
  server.once("close", () => receipts.clear());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return server;
}
