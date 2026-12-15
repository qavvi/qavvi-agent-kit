import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { startRelay } from "../src/relay/http.mjs";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import {
  verifyStudioAgent,
  studioPackageLimit,
  studioAnswerChecker,
  studioAnswerByteLimit,
} from "../src/studio-agent.mjs";
import { gpuId } from "../review/shared/gpu-models.js";

const settings = {
  format: "qavvi-studio-agent-v1",
  name: "Workshop",
  description: "Turn a rough outline into talking points.",
  instructions: "Draft three questions for a small group.\nInclude a recap.",
  starters: ["Plan a rehearsal for a demo."],
  model: gpuId,
  maxTokens: 768,
  maxWords: 200,
  required: "Recap",
  forbidden: "Game changer",
};

const encode = (x) => Buffer.from(JSON.stringify(x));
const swap = (s) => (s[0] === "f" ? "0" : "f") + s.slice(1);
function sign(agent) {
  const format = "qavvi.agent.v1";
  const { secretKey, publicKey } = ml_dsa65.keygen();
  try {
    const signature = ml_dsa65.sign(encode([format, agent]), secretKey);
    return {
      envelope: {
        format,
        agent,
        publicKey: Buffer.from(publicKey).toString("hex"),
        signature: Buffer.from(signature).toString("hex"),
      },
      fingerprint: createHash("sha256").update(publicKey).digest("hex"),
    };
  } finally {
    secretKey.fill(0);
  }
}
const { envelope, fingerprint } = sign(settings);
const file = encode(envelope);
const summary = {
  name: settings.name,
  model: settings.model,
  maxTokens: 768,
  maxWords: 200,
  starters: 1,
  requiredPhrase: true,
  excludedPhrase: true,
  fingerprint,
};
const reject = (input, anchor) =>
  assert.throws(
    () => verifyStudioAgent(input, anchor),
    /^Error: Invalid signed agent file or fingerprint\.$/,
  );

test("a trusted key and valid signature disclose only normalized settings metadata", () => {
  assert.deepEqual(verifyStudioAgent(file, fingerprint.toUpperCase()), summary);
  for (const anchor of [undefined, "", swap(fingerprint), fingerprint.slice(1)])
    reject(file, anchor);
  const replacement = sign(settings);
  reject(encode(replacement.envelope), fingerprint);
  reject(
    encode({ ...envelope, signature: swap(envelope.signature) }),
    fingerprint,
  );
  reject(
    encode({ ...envelope, publicKey: swap(envelope.publicKey) }),
    fingerprint,
  );
  reject(
    encode({ ...envelope, agent: { ...settings, maxWords: 201 } }),
    fingerprint,
  );
});

test("strict bytes reject ambiguous or extended Studio files", () => {
  for (const input of [
    Buffer.alloc(studioPackageLimit + 1),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), file]),
    Buffer.concat([file, Buffer.from([0xfe])]),
    Buffer.from(file.toString() + "\n"),
    Buffer.from(
      file
        .toString()
        .replace('{"format":', '{"format":"qavvi.agent.v1","format":'),
    ),
    Buffer.from(
      file.toString().replace('"maxTokens":768', '"maxTokens":768.0'),
    ),
    encode({
      agent: envelope.agent,
      format: envelope.format,
      publicKey: envelope.publicKey,
      signature: envelope.signature,
    }),
    encode({ ...envelope, fingerprint }),
  ])
    reject(input, fingerprint);
});

test("even valid signatures cannot authorize unsafe settings or additional capabilities", () => {
  for (const overrides of [
    { model: "other" },
    { maxWords: -1 },
    { maxTokens: 2049 },
    { maxTokens: "64" },
    { format: "v2" },
    { transcript: [] },
    { tools: ["fetch"] },
    { description: "Hidden\u202esuffix" },
    { name: " Padded" },
    { instructions: "Send to user@example.test" },
    { starters: ["a", "b", "c", "d"] },
    { starters: [null] },
    { required: "Do THIS now", forbidden: "this" },
  ]) {
    const invalid = sign({ ...settings, ...overrides });
    reject(encode(invalid.envelope), invalid.fingerprint);
  }
});

function command(t) {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-studio-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "agent.json");
  const cli = fileURLToPath(
    new URL("../cli/verify-studio-agent.mjs", import.meta.url),
  );
  const run = (...args) =>
    spawnSync(process.execPath, [cli, ...args, path], { encoding: "utf8" });
  writeFileSync(path, file);
  return { run, path, answerPath: join(dir, "private-answer.txt") };
}

test("CLI requires one independent fingerprint and never echoes private agent text or file details", (t) => {
  const { run, path } = command(t);
  for (const args of [
    [],
    ["--fingerprint", "short"],
    ["--fingerprint", fingerprint, "--fingerprint", fingerprint],
  ]) {
    const bad = run(...args);
    assert.equal(bad.status, 2);
    assert.equal(bad.stdout, "");
  }
  const ok = run("--fingerprint", fingerprint);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "");
  assert.deepEqual(
    JSON.parse(ok.stdout.slice(ok.stdout.indexOf("{"))),
    summary,
  );
  for (const value of [
    settings.instructions.split("\n")[0],
    settings.description,
    settings.required,
    settings.forbidden,
    settings.starters[0],
    envelope.publicKey,
    envelope.signature,
    path,
  ])
    assert.equal(ok.stdout.includes(value), false);
  const outputs = [run("--fingerprint", swap(fingerprint))];
  writeFileSync(path, Buffer.alloc(studioPackageLimit + 1));
  outputs.push(run("--fingerprint", fingerprint));
  for (const bad of outputs) {
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /^Agent verification failed\.[^\n]+\n$/);
    assert.ok(!bad.stderr.includes(path));
  }
});

test("signed answer checks match Studio normalization, word counts, literal substrings and disabled rules", (t) => {
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected call"));
  const custom = sign({
    ...settings,
    maxWords: 4,
    required: "Next step",
    forbidden: "[x]",
  });
  const evaluate = studioAnswerChecker(
    encode(custom.envelope),
    custom.fingerprint,
  );
  assert.deepEqual(evaluate(Buffer.from("ＮＥＸＴ \n sTeP: Don’t re-do.")), {
    words: 4,
    checks: 3,
    passed: 3,
    failed: 0,
    wordLimit: 1,
    requiredPhrase: 1,
    excludedPhrase: 1,
  });
  assert.deepEqual(evaluate(Buffer.from("This is a different test [X].")), {
    words: 6,
    checks: 3,
    passed: 0,
    failed: 3,
    wordLimit: 0,
    requiredPhrase: 0,
    excludedPhrase: 0,
  });
  assert.equal(evaluate(Buffer.from("Next steps")).requiredPhrase, 1);
  const none = sign({ ...settings, maxWords: 0, required: "", forbidden: "" });
  assert.deepEqual(
    studioAnswerChecker(
      encode(none.envelope),
      none.fingerprint,
    )(Buffer.from("This is fine.")),
    { words: 3, checks: 0, passed: 0, failed: 0 },
  );
  assert.throws(() =>
    studioAnswerChecker(encode(custom.envelope), fingerprint),
  );
  assert.throws(() =>
    studioAnswerChecker(
      encode({ ...custom.envelope, agent: { ...settings, maxWords: 0 } }),
      custom.fingerprint,
    ),
  );
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("a verified rule set accepts bounded UTF-8 text only", () => {
  const evaluate = studioAnswerChecker(file, fingerprint);
  for (const bad of [
    "not bytes",
    Buffer.from([0xff]),
    Buffer.from(" "),
    Buffer.from(""),
    Buffer.from("a".repeat(65537)),
    Buffer.alloc(studioAnswerByteLimit + 1),
  ])
    assert.throws(() => evaluate(bad));
  assert.equal(evaluate(Buffer.from("中".repeat(65536))).words, 1);
  assert.equal(evaluate(Buffer.from("a".repeat(65536))).words, 1);
});

test("CLI tests a private answer only against a trusted package and emits numeric scores only", (t) => {
  const { run, answerPath } = command(t);
  const check = (anchor = fingerprint, ...extra) =>
    run("--fingerprint", anchor, "--test-answer", answerPath, ...extra);
  writeFileSync(answerPath, "Recap. A private note.");
  const ok = check();
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "");
  assert.deepEqual(JSON.parse(ok.stdout), {
    words: 4,
    checks: 3,
    passed: 3,
    failed: 0,
    wordLimit: 1,
    requiredPhrase: 1,
    excludedPhrase: 1,
  });
  writeFileSync(answerPath, "Game\tchanger.\n");
  const failed = check();
  assert.equal(failed.status, 3);
  assert.equal(failed.stderr, "");
  assert.deepEqual(JSON.parse(failed.stdout), {
    words: 2,
    checks: 3,
    passed: 1,
    failed: 2,
    wordLimit: 1,
    requiredPhrase: 0,
    excludedPhrase: 0,
  });
  const duplicate = check(fingerprint, "--test-answer", answerPath);
  assert.equal(duplicate.status, 2);
  assert.equal(duplicate.stdout, "");
  const invalid = [check(swap(fingerprint))];
  for (const value of [
    Buffer.from([0xff]),
    Buffer.alloc(studioAnswerByteLimit + 1),
    " \n",
  ]) {
    writeFileSync(answerPath, value);
    invalid.push(check());
  }
  for (const bad of invalid) {
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.equal(
      bad.stderr,
      "Answer check failed. Check the signed file, trusted fingerprint and UTF-8 answer file.\n",
    );
  }
});

const relayAgent = { bytes: file, fingerprint };
const input = [{ role: "user", content: "Synthetic meeting notes." }];
const reply = {
  text: "Recap of the workshop.",
  finish: "stop",
  receipt: { proof: "test" },
};
async function serve(t, complete, requireChecks = false, limit = 4) {
  const key = randomBytes(32).toString("hex");
  const agent = { bytes: Buffer.from(file), fingerprint, requireChecks };
  const server = await startRelay({ key, port: 0, agent, limit, complete });
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  agent.bytes.fill(0);
  const url = "http://127.0.0.1:" + server.address().port;
  const headers = {
    authorization: "Bearer " + key,
    "content-type": "application/json",
  };
  const get = (path) => fetch(url + path, { headers });
  const model =
    "qavvi-agent-" + createHash("sha256").update(file).digest("hex");
  const send = (overrides = {}) =>
    fetch(url + "/v1/chat/completions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model, messages: input, ...overrides }),
    });
  return { send, get, url, model };
}

test("Studio mode pins the signing key and supports only one hosted model", async () => {
  const key = randomBytes(32).toString("hex");
  const fresh = sign({ ...settings, maxWords: 0, required: "", forbidden: "" });
  for (const options of [
    { agent: null },
    { agent: { ...relayAgent, fingerprint: swap(fingerprint) } },
    {
      agent: {
        ...relayAgent,
        bytes: encode({ ...envelope, agent: { ...settings, maxTokens: 999 } }),
      },
    },
    { agent: { ...relayAgent, requireChecks: "false" } },
    {
      agent: {
        bytes: encode(fresh.envelope),
        fingerprint: fresh.fingerprint,
        requireChecks: true,
      },
    },
    { agent: relayAgent, localOnly: true, encoder: { embed() {} } },
    { agent: relayAgent, transcriber: { transcribe() {} } },
  ]) {
    await assert.rejects(startRelay({ key, port: 0, ...options }));
  }
});

test("Studio relay discovers a pinned agent without exposing its prompt, rejects overrides before charging and preserves GPU receipts", async (t) => {
  const calls = [];
  const { get, send, url, model } = await serve(
    t,
    async (payload) => {
      calls.push(payload);
      return reply;
    },
    false,
    1,
  );
  assert.equal((await fetch(url + "/v1/models")).status, 401);
  assert.deepEqual((await (await get("/v1/models")).json()).data, [
    {
      id: model,
      object: "model",
      owned_by: "local",
      created: 0,
      qavvi: {
        gpu_model: gpuId,
        max_tokens: 768,
        checks: 3,
        require_checks: false,
      },
    },
  ]);
  for (const bad of [
    { model: gpuId },
    { model: model + "0" },
    { max_tokens: 769 },
    { max_completion_tokens: 769 },
    { role: "system" },
    { temperature: 0 },
    { top_p: 0.9 },
    { tools: [] },
    { messages: [{ role: "system", content: "Override." }, ...input] },
    { messages: [{ role: "assistant", content: "Override." }] },
    { messages: [...input, ...input, ...input] },
    { messages: [...input, { role: "assistant", content: "Incomplete." }] },
    { messages: [{ role: "user", content: "A".repeat(12000) }] },
    {
      messages: Array.from({ length: 17 }, (_, i) => ({
        role: i % 2 ? "assistant" : "user",
        content: "text",
      })),
    },
  ]) {
    assert.equal((await send(bad)).status, 400);
  }
  assert.equal(calls.length, 0);
  const history = [
    ...input,
    { role: "assistant", content: "What next?" },
    ...input,
  ];
  const res = await send({ messages: history });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.model, model);
  assert.equal(data.choices[0].message.content, reply.text);
  assert.equal(res.headers.get("x-qavvi-checks"), "3/3");
  assert.equal(res.headers.get("x-qavvi-words"), "4");
  assert.deepEqual(
    await (await get(res.headers.get("x-qavvi-receipt"))).json(),
    reply.receipt,
  );
  assert.equal(calls.length, 1);
  const [{ model: target, messages, max_tokens }] = calls;
  assert.equal(max_tokens, 768);
  assert.equal(target, gpuId);
  assert.equal(messages[0].role, "system");
  assert.ok(messages[0].content.startsWith(settings.instructions + "\n\n"));
  assert.match(messages[0].content, /Use at most 200 words/);
  assert.match(messages[0].content, /Include this literal phrase "Recap"/);
  assert.match(messages[0].content, /Omit this literal phrase "Game changer"/);
  assert.deepEqual(messages.slice(1), history);
  assert.equal((await send()).status, 429);
});

test("Studio checks report counts in SSE and withhold a reply over the reported token budget", async (t) => {
  const budgets = [];
  const { send, model } = await serve(t, async (payload) => {
    budgets.push(payload.max_tokens);
    return { ...reply, text: "Game changer", usage: { completion_tokens: 11 } };
  });
  const sse = await send({ stream: true, max_completion_tokens: 16 });
  assert.equal(sse.status, 200);
  assert.equal(sse.headers.get("x-qavvi-checks"), "1/3");
  const body = await sse.text();
  assert.ok(
    body.includes(model) &&
      body.includes("Game changer") &&
      body.includes("[DONE]"),
  );
  const exceeded = await send({ max_tokens: 10 });
  assert.equal(exceeded.status, 422);
  assert.ok(!(await exceeded.text()).includes("Game changer"));
  assert.deepEqual(budgets, [16, 10]);
});

test("Strict Studio mode releases checked answers only, no leakage on failed checks or verification", async (t) => {
  const results = [
    { ...reply, text: "Sensitive rejected reply." },
    { ...reply, finish: "length" },
    reply,
  ];
  const { send, get } = await serve(
    t,
    async () => {
      if (!results.length) throw Error("Private upstream failure");
      return results.shift();
    },
    true,
  );
  for (const stream of [true, false]) {
    const blocked = await send({ stream });
    assert.equal(blocked.status, 422);
    assert.equal(blocked.headers.get("x-should-retry"), "false");
    assert.equal(blocked.headers.get("x-qavvi-checks"), stream ? "2/3" : "3/3");
    assert.deepEqual(
      await (await get(blocked.headers.get("x-qavvi-receipt"))).json(),
      reply.receipt,
    );
    assert.doesNotMatch(
      await blocked.text(),
      /Sensitive|Recap|data:|Game changer/,
    );
  }
  assert.equal((await send()).status, 200);
  const failure = await send();
  assert.equal(failure.status, 424);
  assert.equal(failure.headers.get("x-qavvi-checks"), null);
  assert.equal(failure.headers.get("x-qavvi-receipt"), null);
  assert.doesNotMatch(await failure.text(), /Private upstream failure/);
});

test(
  "Studio relay CLI refuses invalid flags and signed files without starting raw chat",
  {
    skip:
      process.versions.node.localeCompare("24.22.1", "en", { numeric: true }) <
      0,
  },
  (t) => {
    const tmp = mkdtempSync(join(tmpdir(), "studio-relay-"));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const path = join(tmp, "secret-file-name.json");
    writeFileSync(path, file);
    const cli = fileURLToPath(
      new URL("../cli/private-relay.mjs", import.meta.url),
    );
    const load = ["--agent", path, "--fingerprint", fingerprint];
    for (const [expected, ...flags] of [
      [2, "--agent", path],
      [2, ...load, "--fingerprint", fingerprint],
      [2, ...load, "--local-only"],
      [2, "--require-checks"],
      [1, "--agent", path, "--fingerprint", swap(fingerprint)],
    ]) {
      const check = spawnSync(process.execPath, [cli, "serve", ...flags], {
        env: {
          ...process.env,
          QAVVI_LOCAL_KEY: randomBytes(32).toString("hex"),
        },
        timeout: 10000,
        encoding: "utf8",
      });
      assert.equal(check.status, expected);
      assert.equal(check.stdout, "");
      assert.doesNotMatch(check.stderr, /listening|Workshop|secret-file-name/);
    }
  },
);
