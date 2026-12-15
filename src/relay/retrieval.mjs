import { Buffer } from "node:buffer";
import { z } from "zod";

const dimensions = 384;
const embeddingId = "qavvi/minilm-l6-v2";
const rerankId = "qavvi/minilm-l6-v2-rerank";
const descriptor = (id, type) =>
  Object.freeze({ id, object: "model", owned_by: "local", type });
export const retrievalModels = Object.freeze([
  descriptor(embeddingId, "embedding"),
  descriptor(rerankId, "rerank"),
]);

const text = z
  .string()
  .min(1)
  .max(2000)
  .refine((s) => s.trim().length > 0 && s.isWellFormed() && !s.includes("\0"));
const embeddings = z.strictObject({
  model: z.literal(embeddingId),
  input: z.union([text, z.array(text).min(1).max(16)]),
  dimensions: z.literal(dimensions).optional(),
  encoding_format: z.enum(["float", "base64"]).optional(),
});
const rerank = z
  .strictObject({
    model: z.literal(rerankId),
    query: text,
    documents: z.array(text).min(1).max(15),
    top_n: z.number().int().positive().max(15).optional(),
    return_documents: z.literal(false).optional(),
  })
  .refine(
    ({ top_n, documents }) => top_n === undefined || top_n <= documents.length,
  );

const invalid = () => new TypeError("Invalid local retrieval request.");
const unavailable = () => new Error("Local text encoder unavailable.");

function request(path, body) {
  const schema =
    path === "/v1/embeddings"
      ? embeddings
      : path === "/v1/rerank"
        ? rerank
        : null;
  // The HTTP relay parses JSON. Keep direct callers to the same data shape.
  if (
    !schema ||
    !body ||
    typeof body !== "object" ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(body))
  )
    throw invalid();
  for (const field of Reflect.ownKeys(body)) {
    const item = Object.getOwnPropertyDescriptor(body, field);
    if (
      typeof field !== "string" ||
      !item?.enumerable ||
      item.value === undefined
    )
      throw invalid();
    if (Array.isArray(item.value)) {
      if (item.value.length > 16) throw invalid();
      for (let i = 0; i < item.value.length; i++) {
        if (
          typeof Object.getOwnPropertyDescriptor(item.value, i)?.value !==
          "string"
        )
          throw invalid();
      }
    }
  }
  const result = schema.safeParse(body);
  if (!result.success) throw invalid();
  return result.data;
}

function checkSignal(signal) {
  if (signal?.aborted)
    throw new DOMException("Local retrieval canceled.", "AbortError");
}

// Copy only a fixed number of scalar values. Never serialize encoder objects,
// attached properties or custom JSON hooks into the local client response.
function vector(row) {
  if (!Array.isArray(row) || row.length !== dimensions) throw unavailable();
  const values = [];
  let sum = 0;
  for (let i = 0; i < dimensions; i++) {
    const value = Object.getOwnPropertyDescriptor(row, i)?.value;
    if (!Number.isFinite(value)) throw unavailable();
    sum += value * value;
    values.push(value);
  }
  const norm = Math.sqrt(sum);
  if (Math.abs(1 - norm) > 1e-4) throw unavailable();
  return { values, norm };
}

function base64(values) {
  const bytes = Buffer.alloc(dimensions * 4);
  for (let i = 0; i < dimensions; i++) bytes.writeFloatLE(values[i], i * 4);
  return bytes.toString("base64");
}

function cosine(a, b) {
  let dot = 0;
  for (let i = 0; i < dimensions; i++) dot += a.values[i] * b.values[i];
  return Math.max(-1, Math.min(1, dot / (a.norm * b.norm)));
}

export async function retrievalResponse(path, body, encoder, signal) {
  checkSignal(signal);
  const input = request(path, body);
  const texts =
    input.model === embeddingId
      ? typeof input.input === "string"
        ? [input.input]
        : input.input
      : [input.query, ...input.documents];
  const size = texts.length;
  if (typeof encoder?.embed !== "function") throw unavailable();
  let rows;
  try {
    rows = await encoder.embed(texts, signal);
  } catch (error) {
    checkSignal(signal);
    // The tokenizer rejects oversized inputs instead of truncating them.
    // Never reflect a tokenizer or model exception containing submitted text.
    if (error instanceof TypeError) throw invalid();
    throw unavailable();
  }
  checkSignal(signal);
  if (!Array.isArray(rows) || rows.length !== size) throw unavailable();
  const vectors = Array.from({ length: size }, (_, i) =>
    vector(Object.getOwnPropertyDescriptor(rows, i)?.value),
  );
  if (input.model === embeddingId) {
    return {
      object: "list",
      model: input.model,
      data: vectors.map(({ values }, index) => ({
        object: "embedding",
        index,
        embedding: input.encoding_format === "base64" ? base64(values) : values,
      })),
    };
  }

  const [query, ...documents] = vectors;
  const results = documents.map((doc, index) => ({
    index,
    relevance_score: cosine(query, doc),
  }));
  results.sort(
    (a, b) => b.relevance_score - a.relevance_score || a.index - b.index,
  );
  return { results: results.slice(0, input.top_n) };
}
