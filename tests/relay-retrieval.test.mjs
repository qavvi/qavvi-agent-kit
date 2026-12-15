import assert from "node:assert/strict";
import { test } from "node:test";
import {
  retrievalModels,
  retrievalResponse as respond,
} from "../src/relay/retrieval.mjs";

const embed = "/v1/embeddings";
const rerank = "/v1/rerank";
const prompt = "private text to keep offline";
const request = { model: "qavvi/minilm-l6-v2", input: prompt };
const rank = {
  model: "qavvi/minilm-l6-v2-rerank",
  query: prompt,
  documents: ["alpha", "beta"],
};
const vector = (x = 1, y = 0) => [x, y, ...Array(382).fill(0)];
const fixed = (...rows) => ({ embed: async () => rows });

test("model descriptors are immutable, named and strictly local", () => {
  assert.deepEqual(retrievalModels, [
    {
      id: request.model,
      object: "model",
      owned_by: "local",
      type: "embedding",
    },
    { id: rank.model, object: "model", owned_by: "local", type: "rerank" },
  ]);
  assert.throws(() => {
    retrievalModels[0].id = "hosted";
  });
  assert.throws(() => retrievalModels.reverse());
});

test("embeddings accept one text or a bounded batch and return a clean, ordered list of vectors", async (t) => {
  const net = t.mock.method(globalThis, "fetch", async () => {
    throw Error("Unexpected network call");
  });
  const signal = new AbortController().signal;
  const item = vector();
  item.toJSON = () => prompt;
  const output = await respond(
    embed,
    request,
    {
      async embed(texts, passed) {
        assert.deepEqual(texts, [prompt]);
        assert.strictEqual(passed, signal);
        return [item];
      },
    },
    signal,
  );
  assert.deepEqual(output, {
    model: request.model,
    object: "list",
    data: [{ object: "embedding", index: 0, embedding: vector() }],
  });
  assert.ok(!JSON.stringify(output).includes(prompt));
  const texts = Array.from({ length: 16 }, (_, i) =>
    String(i).padEnd(2000, "x"),
  );
  const batch = await respond(
    embed,
    { ...request, input: texts, dimensions: 384, encoding_format: "float" },
    {
      async embed(input) {
        assert.deepEqual(input, texts);
        return input.map((_, i) => (i % 2 ? vector(0, 1) : vector()));
      },
    },
  );
  assert.equal(batch.data.length, 16);
  for (const [i, row] of batch.data.entries()) {
    assert.equal(row.index, i);
    assert.deepEqual(row.embedding, i % 2 ? vector(0, 1) : vector());
  }
  assert.equal(net.mock.callCount(), 0);
});

test("base64 format packs 384 little-endian float32 values per SDK input", async () => {
  const row = vector(-0.6, 0.8);
  const result = await respond(
    embed,
    { ...request, encoding_format: "base64" },
    fixed(row),
  );
  const bytes = Buffer.from(result.data[0].embedding, "base64");
  assert.equal(bytes.length, 384 * 4);
  row.forEach((x, i) => assert.equal(bytes.readFloatLE(i * 4), Math.fround(x)));
});

test("reranking computes signed cosine with deterministic ties, optional top_n and no document echo", async (t) => {
  const net = t.mock.method(globalThis, "fetch", async () => {
    throw Error("Unexpected network call");
  });
  const documents = [
    "opposite",
    "first tie",
    "closest",
    "second tie",
    "unrelated",
  ];
  const rows = [
    vector(),
    vector(-1),
    vector(0.6, 0.8),
    vector(1.000001),
    vector(0.6, 0.8),
    vector(0, 1),
  ];
  const body = { ...rank, documents, return_documents: false };
  const result = await respond(rerank, body, {
    async embed(texts) {
      assert.deepEqual(texts, [prompt, ...documents]);
      return rows;
    },
  });
  const results = [
    { index: 2, relevance_score: 1 },
    { index: 1, relevance_score: 0.6 },
    { index: 3, relevance_score: 0.6 },
    { index: 4, relevance_score: 0 },
    { index: 0, relevance_score: -1 },
  ];
  assert.deepEqual(result, { results });
  assert.deepEqual(
    await respond(rerank, { ...body, top_n: 2 }, fixed(...rows)),
    { results: results.slice(0, 2) },
  );
  const maximum = await respond(
    rerank,
    { ...rank, documents: Array(15).fill(prompt) },
    fixed(...Array(16).fill(vector())),
  );
  assert.deepEqual(
    maximum.results.map((r) => r.index),
    Array.from({ length: 15 }, (_, i) => i),
  );
  assert.equal(net.mock.callCount(), 0);
});

test("unknown options, invalid schemas, oversize requests and non-text inputs fail before encoding", async (t) => {
  const encode = t.mock.fn();
  const getter = t.mock.fn();
  const input = Object.defineProperty({}, 0, { get: getter, enumerable: true });
  const invalid = ["", " \t\n", null, 123, "\ud800", "a\0b", "x".repeat(2001)];
  const shapes = [
    ...invalid,
    undefined,
    [],
    [[prompt]],
    new Array(4),
    Array(17).fill(prompt),
    [1, 2],
    [input],
    ...invalid.map((x) => [prompt, x]),
  ];
  const invalidEmbeds = [
    null,
    [],
    undefined,
    {},
    Object.create(request),
    { ...request, model: rank.model },
    { ...request, user: "identity" },
    { ...request, dimensions: 128 },
    { ...request, encoding_format: "json" },
    Object.defineProperty({ ...request }, "input", {
      get: getter,
      enumerable: true,
    }),
    ...shapes.map((input) => ({ ...request, input })),
  ];
  const invalidRanks = [
    { ...rank, model: request.model },
    { ...rank, return_documents: true },
    { ...rank, unknown: true },
    { ...rank, documents: Array(16).fill(prompt) },
    ...[0, -1, 1.2, 3, "1", null].map((top_n) => ({ ...rank, top_n })),
    ...shapes.map((documents) => ({ ...rank, documents })),
    ...invalid.map((query) => ({ ...rank, query })),
  ];
  for (const [path, bodies] of [
    [embed, invalidEmbeds],
    [rerank, invalidRanks],
    ["/v1/unknown", [request]],
  ]) {
    for (const body of bodies)
      await assert.rejects(respond(path, body, { embed: encode }), TypeError);
  }
  assert.equal(encode.mock.callCount(), 0);
  assert.equal(getter.mock.callCount(), 0);
});

test("bad encoder outputs and runtime errors remain generic and never expose submitted text", async () => {
  const getter = Object.defineProperty(vector(), 0, {
    get() {
      throw TypeError(prompt);
    },
  });
  for (const encoder of [
    null,
    {},
    fixed(),
    fixed(vector(), vector()),
    fixed(null),
    fixed([]),
    fixed(new Array(384)),
    fixed([...vector(), 0]),
    fixed(vector(0)),
    fixed(vector(1.1)),
    fixed(vector(NaN)),
    fixed(vector(Infinity)),
    fixed(vector("1")),
    fixed(getter),
    {
      async embed() {
        throw Error(prompt);
      },
    },
  ]) {
    await assert.rejects(
      respond(embed, request, encoder),
      (e) => e.constructor === Error && !e.message.includes(prompt),
    );
  }
  await assert.rejects(
    respond(rerank, rank, fixed(vector(), vector(), vector(0))),
    (e) => e.constructor === Error,
  );
  await assert.rejects(
    respond(embed, request, {
      async embed() {
        throw TypeError("Too many tokens " + prompt);
      },
    }),
    (e) => e.constructor === TypeError && !e.message.includes(prompt),
  );
});

test("cancellation before or during embedding never returns a partial result", async (t) => {
  const controller = new AbortController();
  const encode = t.mock.fn(async (_texts, signal) => {
    assert.strictEqual(signal, controller.signal);
    controller.abort(new Error(prompt));
    return [vector()];
  });
  for (let i = 0; i < 2; i++) {
    await assert.rejects(
      respond(embed, request, { embed: encode }, controller.signal),
      (e) => e.name === "AbortError" && !e.message.includes(prompt),
    );
  }
  assert.equal(encode.mock.callCount(), 1);
});
