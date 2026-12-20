import { test } from "node:test";
import assert from "node:assert/strict";
import { InferenceClient } from "@nearai/inference-sdk/node";
import { createConfidentialClient } from "qavvi-agent-kit/confidential";
import { gpuModels } from "../review/shared/gpu-models.js";
import { base } from "../src/relay/wire.mjs";

const model = "Qwen/Qwen3.6-35B-A3B-FP8";
const config = { model, maxCalls: 1 };
const input = { messages: [{ role: "user", content: "sensitive input" }] };
const supported =
  process.versions.node.localeCompare("24.22.1", "en", { numeric: true }) >= 0;
const testClient = supported ? test : test.skip;

if (!supported)
  test("the confidential client refuses an unsupported Node runtime", () => {
    assert.throws(() => createConfidentialClient(config), /24\.22\.1/);
  });

testClient(
  "the Node client requires a bounded, known model and fixes the host",
  (t) => {
    const network = t.mock.method(globalThis, "fetch", () => assert.fail());
    for (const { id } of gpuModels) {
      const options = { model: id, maxCalls: 100 };
      const client = createConfidentialClient(options);
      options.model = "swap";
      options.maxCalls = 999;
      assert.equal(client.model, id);
      assert.equal(client.remaining, 100);
      assert.ok(Object.isFrozen(client));
    }
    for (const options of [
      undefined,
      {},
      { model },
      { maxCalls: 1 },
      ...[0, 0.5, 101, Infinity, "10"].map((maxCalls) => ({ model, maxCalls })),
      { ...config, model: model.toLowerCase() },
      { ...config, model: "external/provider" },
      { ...config, baseUrl: "https://example.org/" },
      { ...config, apiKey: "private" },
      { ...config, getMossAccessToken: "static.token.value" },
      { ...config, verify: false },
      { ...config, fetch: () => {} },
    ])
      assert.throws(() => createConfidentialClient(options), TypeError);
    assert.equal(network.mock.callCount(), 0);
  },
);

testClient(
  "invalid input fails locally and preserves the call budget",
  async (t) => {
    const network = t.mock.method(globalThis, "fetch", () => assert.fail());
    const client = createConfidentialClient(config);
    for (const args of [
      { messages: [] },
      { messages: Array(18).fill(input.messages[0]) },
      { messages: [{ role: "user", content: " ".repeat(12) }] },
      { messages: [{ role: "system", content: "🦉".repeat(6001) }] },
      { messages: [{ role: "assistant", content: "a", name: "extra" }] },
      {
        messages: [
          {
            role: "user",
            content: [{ type: "image", url: "https://example.org" }],
          },
        ],
      },
      { messages: [{ role: "tool", content: "external" }] },
      { max_tokens: 0 },
      { max_tokens: 2049 },
      { max_tokens: "10" },
      { max_completion_tokens: 2049 },
      { max_tokens: 10, max_completion_tokens: 10 },
      { top_p: -0.1 },
      { temperature: 2.1 },
      { stream: true },
      { stream_options: {} },
      { model },
      { store: true },
      { n: 2 },
      { tools: [] },
      { url: "https://example.org" },
      { headers: { authorization: "test" } },
    ])
      await assert.rejects(client.chat({ ...input, ...args }), TypeError);
    assert.equal(network.mock.callCount(), 0);
    assert.equal(client.remaining, 1);
  },
);

testClient(
  "hardware checks require no prompt, bad evidence never dispatches and chat consumes one attempt",
  async (t) => {
    const requests = [];
    t.mock.method(globalThis, "fetch", async (address, opts) => {
      const req = new Request(address, opts);
      requests.push(req);
      return Response.json(
        req.url.includes("status?") ? { model, available: true } : {},
      );
    });
    const getMossAccessToken = t.mock.fn();
    const client = createConfidentialClient({ ...config, getMossAccessToken });
    await assert.rejects(client.verify(), /Could not verify/);
    assert.equal(client.remaining, 1);
    assert.ok(
      requests.some((req) => req.url.startsWith(base + "attestation/report")),
    );
    assert.ok(requests.every((req) => !req.url.includes("status?")));
    requests.length = 0;
    await assert.rejects(client.chat(input), /No verified reply/);
    assert.ok(
      requests.some((req) => req.url.startsWith(base + "attestation/report")),
    );
    assert.equal(
      requests.filter((req) => req.url.includes("status?")).length,
      1,
    );
    assert.ok(
      requests.every(
        (req) =>
          req.method === "GET" &&
          req.url.startsWith(base) &&
          !req.body &&
          !req.headers.has("Authorization"),
      ),
    );
    assert.equal(client.remaining, 0);
    assert.equal(getMossAccessToken.mock.callCount(), 0);
    await assert.rejects(client.chat(input), /limit reached/);
  },
);

testClient(
  "the Node client surfaces only fixed wallet denials after the encrypted POST",
  async (t) => {
    // Simulate the verified model and a sealed request. Exercise the SDK's
    // actual transport error wrapping without sending prompts or credentials.
    const deployment = {
      runtimeMeasurements: {
        composeHash:
          "e4b83d924284eece9b972d8e18bd88dac4dd529031b00311ef5044eaa60ba8d9",
      },
    };
    t.mock.method(InferenceClient.prototype, "verify", async () => ({
      gateway: { deployment, deploymentProvenance: "verified" },
      models: [
        {
          deployment,
          deploymentProvenance: "verified",
          gpuEvidence: "verified",
          signer: { signingAlgo: "ed25519" },
          signingPublicKey: "test",
        },
      ],
    }));
    t.mock.method(
      InferenceClient.prototype,
      "sendSecureCompletion",
      async function () {
        return this.sendCompletionRequest({
          transport: { fetch: this.createGatewayFetch() },
          request: new Request(base + "chat/completions", {
            method: "POST",
            headers: {
              "x-signing-algo": "ed25519",
              "x-encryption-version": "4",
              "x-no-aliasing": "true",
              "x-model-pub-key": "1".repeat(64),
              "x-client-pub-key": "2".repeat(64),
            },
            body: JSON.stringify({
              model,
              stream: false,
              encrypted_request: "0".repeat(656),
            }),
          }),
        });
      },
    );
    let status = 401;
    const sent = [];
    t.mock.method(globalThis, "fetch", async (url, options) => {
      if (String(url).includes("status?"))
        return Response.json({ model, available: true });
      sent.push(options.headers["x-qavvi-identity"]);
      return Response.json({ error: "private response" }, { status });
    });
    let n = 0;
    const client = createConfidentialClient({
      model,
      maxCalls: 2,
      getMossAccessToken: async () => "fake." + ++n + ".session",
    });
    for (status of [401, 403]) {
      await assert.rejects(client.chat(input), (error) => {
        assert.equal(error.status, status);
        assert.match(
          error.message,
          status === 401 ? /wallet sign-in/ : /eligibility/,
        );
        assert.doesNotMatch(
          error.message,
          /private response|sensitive|session/,
        );
        assert.equal(error.cause, undefined);
        return true;
      });
    }
    assert.deepEqual(sent, ["fake.1.session", "fake.2.session"]);
  },
);

testClient(
  "one operation at a time, no retries, no upstream error content",
  async (t) => {
    let release;
    const stalled = new Promise((_, reject) => {
      release = reject;
    });
    const fetch = t.mock.method(globalThis, "fetch", () => stalled);
    const client = createConfidentialClient({ ...config, maxCalls: 2 });
    const first = client.chat(input);
    await assert.rejects(client.chat(input), /in progress/);
    await assert.rejects(client.verify(), /in progress/);
    assert.equal(client.remaining, 1);
    release(Error("sensitive input"));
    await assert.rejects(first, (cause) => {
      assert.doesNotMatch(cause.message, /sensitive input/);
      assert.equal(cause.cause, undefined);
      return true;
    });
    assert.equal(fetch.mock.callCount(), 1);
    await assert.rejects(client.chat(input), /No verified reply/);
    assert.equal(client.remaining, 0);
    assert.equal(fetch.mock.callCount(), 2);
  },
);
