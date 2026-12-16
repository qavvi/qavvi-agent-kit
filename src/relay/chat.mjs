import { z } from "zod";
import { isGpuModel } from "../../review/shared/gpu-models.js";

export const maxBody = 96 * 1024;
const tokens = z.number().int().min(1).max(2048).optional();
const completion = z.strictObject({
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
});

function valid(body) {
  return (
    !(body.max_tokens && body.max_completion_tokens) &&
    (!body.stream_options || body.stream) &&
    body.messages.reduce((sum, message) => sum + message.content.length, 0) <=
      12000
  );
}

export const chat = completion.refine(valid);
export const directChat = completion
  .omit({ model: true, stream: true, stream_options: true })
  .refine(valid);

export function prepareChat(body, studio, gateway, paired) {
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
