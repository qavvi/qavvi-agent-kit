import { createHash } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { z } from "zod";
import { privatize } from "../../shared/private-mask.js";
import { startRelay } from "./http.mjs";
import { validKey } from "./key.mjs";

// Operators choose a provider once. Local clients cannot set the URL, headers,
// key or routing parameters. Only the reviewed text request leaves the device.
const providers = new Map([
  ["openai", "https://api.openai.com/v1/chat/completions"],
  ["anthropic", "https://api.anthropic.com/v1/chat/completions"],
  [
    "gemini",
    "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
  ],
]);
const format = "qavvi.local-gateway.v1";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const hex = (bytes) => Buffer.from(bytes).toString("hex");
const hexField = (size) =>
  z
    .string()
    .length(size * 2)
    .regex(/^[a-f0-9]+$/);
const modelName = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/);
const record = z.strictObject({
  format: z.literal(format),
  id: z.string().regex(/^chatcmpl-[a-f0-9]{32}$/),
  provider: z.string().refine((id) => providers.has(id)),
  model: modelName,
  strict: z.boolean(),
  redactions: z.number().int().nonnegative(),
  approvedAt: z.number().int().positive(),
  requestHash: hexField(32),
  answerHash: hexField(32),
});
const envelope = z.strictObject({
  record,
  publicKey: hexField(ml_dsa65.lengths.publicKey),
  signature: hexField(ml_dsa65.lengths.signature),
});
const signingBytes = (fields) =>
  Buffer.from(JSON.stringify(record.parse(fields)));

function requireValid(ok) {
  if (!ok) throw Error("Invalid gateway data.");
}

export function verifyGatewayReceipt(
  input,
  fingerprint,
  { request, answer } = {},
) {
  requireValid(
    input instanceof Uint8Array &&
      input.length <= 16384 &&
      validKey(fingerprint),
  );
  const parsed = envelope.safeParse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input)),
  );
  requireValid(parsed.success);
  const { record: fields, publicKey, signature } = parsed.data;
  const key = Buffer.from(publicKey, "hex");
  requireValid(
    digest(key) === fingerprint &&
      ml_dsa65.verify(Buffer.from(signature, "hex"), signingBytes(fields), key),
  );
  if (request !== undefined)
    requireValid(digest(request) === fields.requestHash);
  if (answer !== undefined) requireValid(digest(answer) === fields.answerHash);
  return fields;
}

async function readReply(response, model, forbidden) {
  if (
    response.status !== 200 ||
    response.redirected ||
    !response.body ||
    !/^application\/json(?:$|\s*;)/i.test(
      response.headers.get("content-type") ?? "",
    )
  ) {
    await response.body?.cancel();
    throw Error("Unexpected gateway response.");
  }
  let size = 0;
  const parts = [];
  for await (const chunk of response.body) {
    requireValid((size += chunk.length) <= 512 * 1024);
    parts.push(chunk);
  }
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(
    Buffer.concat(parts),
  );
  const data = JSON.parse(raw);
  const choice = data.choices?.[0];
  const text = choice?.message?.content;
  // A dated release of the configured alias may be returned by the provider.
  requireValid(
    typeof data.model === "string" &&
      (data.model === model ||
        (data.model.startsWith(model + "-") &&
          /^(?:\d{8}|\d{4}-\d{2}-\d{2})$/.test(
            data.model.slice(model.length + 1),
          ))),
  );
  requireValid(
    Array.isArray(data.choices) &&
      data.choices.length === 1 &&
      choice?.message?.role === "assistant" &&
      !choice.message.tool_calls &&
      !choice.message.function_call &&
      ["stop", "length"].includes(choice.finish_reason) &&
      typeof text === "string" &&
      text.trim() &&
      text.length <= 65536 &&
      !forbidden.some((secret) => text.includes(secret)),
  );
  const { prompt_tokens, completion_tokens, total_tokens } = data.usage ?? {};
  const usage =
    [prompt_tokens, completion_tokens, total_tokens].every(
      (v) => Number.isSafeInteger(v) && v >= 0,
    ) && prompt_tokens + completion_tokens === total_tokens
      ? { prompt_tokens, completion_tokens, total_tokens }
      : undefined;
  return { text, finish: choice.finish_reason, usage };
}

export async function startGateway({
  key,
  provider,
  model,
  token,
  approve,
  strict = false,
  port = 4108,
  limit = 10,
  send = fetch,
}) {
  const endpoint = providers.get(provider);
  requireValid(
    endpoint &&
      validKey(key) &&
      typeof token === "string" &&
      /^[A-Za-z0-9_=.~-]{16,512}$/.test(token) &&
      token !== key &&
      modelName.safeParse(model).success &&
      !model.includes(key) &&
      !model.includes(token) &&
      typeof approve === "function" &&
      typeof strict === "boolean" &&
      process.env.NODE_TLS_REJECT_UNAUTHORIZED !== "0",
  );
  const { publicKey, secretKey } = ml_dsa65.keygen();
  const fingerprint = digest(publicKey);
  const gateway = {
    model: {
      id: "reviewed/" + provider + "/" + model,
      object: "model",
      created: 0,
      owned_by: provider,
      qavvi: { execution: "reviewed-external", strict, fingerprint },
    },
    async complete({ messages, max_tokens, temperature, top_p }, signal, id) {
      const blocked = { blocked: true };
      if (
        messages.some(
          ({ content }) =>
            content.includes(token) || /[a-f0-9]{64}/i.test(content),
        )
      )
        return blocked;
      const masked = privatize(messages);
      if (
        (strict && masked.count) ||
        masked.entries.some(
          ({ kind }) => kind === "PRIVATE_KEY" || kind === "CREDENTIAL",
        )
      )
        return blocked;

      // JSON escaping is shared by the terminal preview and dispatch. No raw
      // terminal control sequences, bidirectional overrides or invisible text.
      const body = JSON.stringify({
        model,
        messages: masked.messages,
        stream: false,
        ...(provider === "openai"
          ? { max_completion_tokens: max_tokens, store: false }
          : { max_tokens }),
        temperature,
        top_p,
      }).replace(
        /[^\x20-\x7e]/g,
        (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"),
      );
      if (body.includes(key) || body.includes(token) || body.length > 96 * 1024)
        return blocked;
      const requestHash = digest(body);
      const review = AbortSignal.any([signal, AbortSignal.timeout(45000)]);
      let approved;
      try {
        approved = await approve(
          Object.freeze({
            endpoint,
            body,
            redactions: masked.count,
            requestHash,
          }),
          review,
        );
      } catch {
        return blocked;
      }
      if (approved !== true || review.aborted) return blocked;

      const approvedAt = Date.now();
      const response = await send(endpoint, {
        method: "POST",
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        headers: {
          authorization: "Bearer " + token,
          "content-type": "application/json",
          accept: "application/json",
        },
        body,
        signal,
      });
      const reply = await readReply(response, model, [token, key]);
      signal.throwIfAborted();
      const fields = {
        format,
        id,
        provider,
        model,
        strict,
        redactions: masked.count,
        approvedAt,
        requestHash,
        answerHash: digest(reply.text),
      };
      return {
        ...reply,
        receipt: {
          record: fields,
          publicKey: hex(publicKey),
          signature: hex(ml_dsa65.sign(signingBytes(fields), secretKey)),
        },
      };
    },
  };

  try {
    const server = await startRelay({ key, limit, port, gateway });
    server.once("close", () => secretKey.fill(0));
    return { server, fingerprint, id: gateway.model.id };
  } catch (err) {
    secretKey.fill(0);
    throw err;
  }
}
