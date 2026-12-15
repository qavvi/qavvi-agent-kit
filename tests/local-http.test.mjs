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
  return { key, calls, send, url };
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

const audio = "/v1/audio/transcriptions";
function wavBody() {
  const data = Buffer.alloc(44 + 32000);
  data.write("RIFF", 0);
  data.writeUInt32LE(data.length - 8, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16000, 24);
  data.writeUInt32LE(32000, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(32000, 40);
  const form = new FormData();
  form.append("model", "qavvi/whisper-tiny-en");
  form.append("file", new Blob([data], { type: "audio/wav" }), "recording.wav");
  return form;
}
test("speech-only route authenticates before decoding and exposes no hosted chat", async (t) => {
  let requests = 0;
  const transcriber = {
    async transcribe(samples, signal) {
      assert.ok(samples instanceof Float32Array);
      assert.equal(samples.length, 16000);
      signal.throwIfAborted();
      requests++;
      return "sample text";
    },
  };
  const { key, calls, url, send } = await launch(t, {
    transcriber,
    localOnly: true,
  });
  const post = (headers) =>
    fetch(url + audio, {
      method: "POST",
      body: wavBody(),
      headers: { Authorization: "Bearer " + key, ...headers },
    });
  assert.deepEqual(
    (await (await send("/v1/models")).json()).data.map((d) => d.id),
    ["qavvi/whisper-tiny-en"],
  );
  assert.equal((await send(chat, ask)).status, 404);
  assert.equal((await send(embeddings, sample)).status, 404);
  assert.equal((await send(audio, sample)).status, 400);
  assert.equal((await post({ Authorization: "" })).status, 401);
  assert.equal((await post({ Origin: "https://example.com" })).status, 403);
  assert.equal(requests, 0);
  const r = await post({});
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("x-qavvi-execution"), "local");
  assert.equal(r.headers.get("x-qavvi-receipt"), null);
  assert.deepEqual(await r.json(), { text: "sample text" });
  assert.equal(requests, 1);
  assert.deepEqual(calls, []);
  const other = await launch(t, { encoder, localOnly: true });
  assert.equal((await other.send(audio, sample)).status, 404);
});
test("speech failures never disclose model errors or use the chat allowance", async (t) => {
  const transcriber = {
    async transcribe() {
      throw Error("private recording");
    },
  };
  const { url, key, send, calls } = await launch(t, { transcriber });
  const r = await fetch(url + audio, {
    method: "POST",
    headers: { Authorization: "Bearer " + key },
    body: wavBody(),
  });
  assert.equal(r.status, 503);
  assert.doesNotMatch(await r.text(), /private recording/);
  assert.deepEqual(calls, []);
  assert.equal((await send(chat, ask)).status, 424);
  assert.equal(calls.length, 1);
});
