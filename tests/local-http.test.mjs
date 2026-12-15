import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { startRelay } from "../src/relay/http.mjs";
import { gpuId } from "../review/shared/gpu-models.js";
import { retrievalModels } from "../src/relay/retrieval.mjs";
const secret = () => randomBytes(32).toString("hex");
const [embed, rank] = retrievalModels;
const embeddings = "/v1/embeddings",
  rerank = "/v1/rerank",
  chat = "/v1/chat/completions";
const sample = { model: embed.id, input: "a private example" };
const ask = { model: gpuId, messages: [{ role: "user", content: "hi" }] };
const vec = [1, ...new Array(383).fill(0)];
const encoder = { embed: async (texts) => texts.map(() => vec) };
async function launch(t, options) {
  const key = secret();
  const calls = [];
  const server = await startRelay({
    key,
    port: 0,
    limit: 1,
    complete: async (input) => {
      calls.push(input);
      throw Error();
    },
    ...options,
  });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const url = "http://127.0.0.1:" + server.address().port;
  const send = (path, body, headers = {}) =>
    fetch(url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { key, calls, send };
}
test("local-only mode rejects hosted calls and announces only installed retrieval models", async (t) => {
  await assert.rejects(startRelay({ key: secret(), port: 0, localOnly: true }));
  const { key, calls, send } = await launch(t, { encoder, localOnly: true });
  assert.deepEqual(
    (await (await send("/v1/models")).json()).data,
    retrievalModels,
  );
  assert.equal((await send(chat, ask)).status, 404);
  assert.equal(
    (await send(embeddings, sample, { Authorization: "" })).status,
    401,
  );
  assert.equal(
    (await send(embeddings, sample, { Origin: "https://example.org" })).status,
    403,
  );
  assert.equal(
    (await send(embeddings, { ...sample, input: ["x", key] })).status,
    400,
  );
  assert.equal((await send(embeddings + "?x=1", sample)).status, 404);
  const response = await send(embeddings, sample);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-qavvi-execution"), "local");
  assert.equal(response.headers.get("x-qavvi-receipt"), null);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual((await response.json()).data[0].embedding, vec);
  const results = await send(rerank, {
    model: rank.id,
    query: "1",
    documents: ["a", "b"],
    top_n: 1,
  });
  assert.equal(results.status, 200);
  assert.deepEqual((await results.json()).results, [
    { index: 0, relevance_score: 1 },
  ]);
  assert.deepEqual(calls, []);
});
test("optional local endpoints preserve the confidential quota and never route inputs to chat", async (t) => {
  const off = await launch(t, {});
  assert.equal((await off.send(embeddings, sample)).status, 404);
  const { send, calls } = await launch(t, { encoder });
  assert.equal((await send(rerank, sample)).status, 400);
  assert.equal((await send(embeddings, sample)).status, 200);
  assert.equal((await send(chat, ask)).status, 424);
  assert.equal((await send(chat, ask)).status, 429);
  assert.equal((await send(embeddings, sample)).status, 200);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].messages, ask.messages);
});
test("retrieval failures stay local and return no submitted content", async (t) => {
  const { send, calls } = await launch(t, {
    encoder: {
      embed: async () => {
        throw Error(sample.input);
      },
    },
  });
  const res = await send(embeddings, sample);
  assert.equal(res.status, 503);
  assert.equal((await res.text()).includes(sample.input), false);
  assert.deepEqual(calls, []);
});
