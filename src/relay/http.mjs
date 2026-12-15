import { createServer } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { gpuModels, isGpuModel } from "../../review/shared/gpu-models.js";
import { retrievalModels, retrievalResponse } from "./retrieval.mjs";
import { transcriptionModel, transcriptionResponse } from "./transcription.mjs";
import { validKey } from "./key.mjs";
import { studioRelayModel } from "../studio-agent.mjs";
import { confidentialChat } from "./confidential.mjs";

const host = "127.0.0.1";
const maxBody = 96 * 1024;
const tokens = z.number().int().min(1).max(2048).optional();
const chat = z
  .strictObject({
    model: z.string(),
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

function prepareChat(body, studio, gateway, paired) {
  if (!body) return;
  if (studio) return studio.prepare(body);
  if (paired) {
    if (
      body.model !== paired.model ||
      body.temperature !== undefined ||
      body.top_p !== undefined
    )
      return;
    return {
      messages: body.messages,
      max_tokens: body.max_tokens ?? body.max_completion_tokens ?? 1024,
    };
  }
  if (gateway ? body.model !== gateway.model.id : !isGpuModel(body.model))
    return;
  return {
    model: body.model,
    messages: body.messages,
    max_tokens: body.max_tokens ?? body.max_completion_tokens ?? 1024,
    temperature: body.temperature,
    top_p: body.top_p,
  };
}

async function parse(req, key) {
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
  // Check decoded strings as well as ordinary JSON text, including escaped
  // characters. Do not embed a local key or forward one to a worker.
  if (JSON.stringify(body).includes(key)) return;
  return body;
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
  encoder,
  transcriber,
  localOnly = false,
  agent,
  gateway,
  paired,
  pinnedModel,
}) {
  if (
    !validKey(key) ||
    (pinnedModel !== undefined &&
      (!isGpuModel(pinnedModel) ||
        paired !== undefined ||
        gateway !== undefined ||
        localOnly ||
        encoder !== undefined ||
        transcriber !== undefined ||
        agent !== undefined)) ||
    (paired !== undefined &&
      (typeof paired?.complete !== "function" ||
        typeof paired.model !== "string" ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,127}$/.test(paired.model) ||
        typeof paired.fingerprint !== "string" ||
        !/^[a-f0-9]{64}$/.test(paired.fingerprint) ||
        gateway !== undefined ||
        localOnly ||
        encoder !== undefined ||
        transcriber !== undefined ||
        agent !== undefined ||
        complete !== confidentialChat)) ||
    (gateway !== undefined &&
      (typeof gateway?.complete !== "function" ||
        !gateway.model?.id ||
        localOnly ||
        encoder ||
        transcriber ||
        agent !== undefined ||
        complete !== confidentialChat)) ||
    (agent !== undefined && (localOnly || encoder || transcriber)) ||
    typeof localOnly !== "boolean" ||
    (localOnly && !encoder && !transcriber) ||
    (transcriber !== undefined &&
      typeof transcriber?.transcribe !== "function") ||
    (encoder !== undefined && typeof encoder?.embed !== "function") ||
    !Number.isInteger(port) ||
    port < 0 ||
    port > 65535 ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 100
  )
    throw Error("Invalid relay settings.");
  const studio = agent === undefined ? undefined : studioRelayModel(agent);
  const hostedModels = paired
    ? [
        {
          id: paired.model,
          object: "model",
          created: 0,
          owned_by: "private-worker",
          qavvi: { mode: "private-worker", fingerprint: paired.fingerprint },
        },
      ]
    : studio || gateway
      ? [(studio ?? gateway).model]
      : gpuModels
          .filter(({ id }) => pinnedModel === undefined || id === pinnedModel)
          .map(({ id }) => ({
            id,
            object: "model",
            created: 0,
            owned_by: "qavvi",
          }));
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
          data: [
            ...(localOnly ? [] : hostedModels),
            ...(encoder ? retrievalModels : []),
            ...(transcriber ? [transcriptionModel] : []),
          ],
        });
      }
      const id = /^\/v1\/receipts\/(chatcmpl-[a-f0-9]{32})$/.exec(req.url)?.[1];
      if (req.method === "GET" && id && receipts.has(id))
        return json(res, 200, receipts.get(id));
      const retrieve =
        !!encoder && (req.url === "/v1/embeddings" || req.url === "/v1/rerank");
      const audio = !!transcriber && req.url === "/v1/audio/transcriptions";
      const local = audio || retrieve;
      if (
        req.method !== "POST" ||
        (!local && (localOnly || req.url !== "/v1/chat/completions"))
      ) {
        return error(res, 404, "not_found", "No such local route.");
      }
      // Authentication and the shared concurrency gate precede multipart parsing.
      const raw = audio
        ? undefined
        : await parse(req, key).catch(() => undefined);
      if (res.destroyed) return;
      const body = local ? raw : chat.safeParse(raw).data;
      // Enforce the same allowlist as /v1/models before spending an attempt
      // or contacting a provider, including for hardware verification.
      const prepared =
        local || !hostedModels.some(({ id }) => id === body?.model)
          ? undefined
          : prepareChat(body, studio, gateway, paired);
      if (
        !audio &&
        (local
          ? !body
          : !prepared || (studio && JSON.stringify(prepared).includes(key)))
      )
        return error(
          res,
          400,
          "invalid_request_error",
          retrieve
            ? "Expected a supported local model and valid JSON input."
            : studio
              ? "Use the Studio model from /v1/models with alternating user and assistant messages within the signed limits."
              : "Expected a supported model and text messages. Check options and limits.",
        );
      if (pending || (!local && !remaining))
        return error(
          res,
          429,
          "rate_limit_exceeded",
          pending
            ? "One local request is already running."
            : "Local session attempt limit reached.",
        );
      pending = true;
      if (!local) remaining--;
      const cancel = new AbortController();
      res.once("close", () => cancel.abort());
      const signal = AbortSignal.any([
        cancel.signal,
        AbortSignal.timeout(100000),
      ]);
      try {
        if (local) {
          const output = audio
            ? await transcriptionResponse(req, transcriber, signal)
            : await retrievalResponse(req.url, body, encoder, signal);
          signal.throwIfAborted();
          res.setHeader("X-Qavvi-Execution", "local");
          return json(res, 200, output);
        }
        const id = "chatcmpl-" + randomBytes(16).toString("hex");
        // Keep the paired route exclusive. A failed operation must never dispatch
        // the same message to a cloud model, even when its alias matches.
        let result;
        if (paired) {
          const reply = await paired.complete(prepared, signal);
          if (
            typeof reply?.answer !== "string" ||
            !reply.answer.trim() ||
            !["stop", "length"].includes(reply.finish) ||
            !reply.evidence ||
            reply.answer.includes(key) ||
            /qavvi-pair-v1:/i.test(reply.answer)
          )
            throw Error();
          result = {
            text: reply.answer,
            finish: reply.finish,
            receipt: reply.evidence,
          };
          res.setHeader("X-Qavvi-Execution", "private-worker");
        } else
          result = gateway
            ? await gateway.complete(prepared, signal, id)
            : await complete(prepared, signal);
        signal.throwIfAborted();
        if (gateway) {
          res.setHeader("X-Qavvi-Execution", "reviewed-external");
          if (result.blocked)
            return error(
              res,
              422,
              "gateway_blocked",
              "Local policy or review withheld this request. Nothing was sent.",
            );
        }
        if (receipts.size >= 4) receipts.delete(receipts.keys().next().value);
        receipts.set(id, result.receipt);
        setTimeout(() => receipts.delete(id), 5 * 60000).unref();
        res.setHeader("X-Qavvi-Receipt", "/v1/receipts/" + id);
        if (studio) {
          const score = studio.evaluate(Buffer.from(result.text));
          res.setHeader("X-Qavvi-Checks", score.passed + "/" + score.checks);
          res.setHeader("X-Qavvi-Words", String(score.words));
          if (
            result.usage?.completion_tokens > prepared.max_tokens ||
            (studio.model.qavvi.require_checks &&
              (score.failed || result.finish !== "stop"))
          ) {
            return error(
              res,
              422,
              "agent_output_rejected",
              "Reply withheld. Check the output budget and signed answer rules before another request.",
            );
          }
        }
        answer(res, id, body, result);
      } catch (err) {
        if (local && !res.destroyed && !res.headersSent) {
          if (err instanceof TypeError)
            return error(
              res,
              400,
              "invalid_request_error",
              audio
                ? "Check the audio model and file. Use a mono 16 kHz PCM16 WAV from 1 to 30 seconds."
                : "Check the local model, input lengths and retrieval options.",
            );
          return error(
            res,
            503,
            "local_model_unavailable",
            "Local processing failed. Nothing was sent to a provider.",
          );
        }
        if (paired && !res.destroyed && !res.headersSent)
          return error(
            res,
            424,
            "private_worker_failed",
            "No verified reply from your worker. No retry or model switch was made.",
          );
        if (gateway && !res.destroyed && !res.headersSent)
          return error(
            res,
            424,
            "external_gateway_failed",
            "No usable reply. An approved call may have consumed provider quota.",
          );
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
