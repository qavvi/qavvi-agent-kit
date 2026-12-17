import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { createServer } from "node:https";
import { once } from "node:events";
import { TLSSocket } from "node:tls";
import { nearDirectKey, appKey } from "../src/relay/key.mjs";
import { createNearDirectClient } from "qavvi-agent-kit/near-direct";
import { group, hybridSession } from "../src/relay/hybrid-tls.mjs";

const input = { messages: [{ role: "user", content: "only for the model" }] };
test("direct inference fixes the model and host, and never reads a key implicitly", async () => {
  for (const options of [
    {},
    { maxCalls: 0 },
    { maxCalls: 101 },
    { maxCalls: 1, apiKey: "hidden" },
    { maxCalls: 1, baseUrl: "https://example.org" },
    { maxCalls: 1, verify: false },
    { maxCalls: 1, model: "other" },
  ])
    assert.throws(() => createNearDirectClient(options), TypeError);
  const client = createNearDirectClient({ maxCalls: 1 });
  assert.ok(Object.isFrozen(client));
  assert.equal(client.model, "z-ai/glm-5.3-flash");
  await assert.rejects(client.chat(input), /requires a NEAR/);
  await assert.rejects(client.chat({ ...input, max_tokens: 2049 }), TypeError);
  await assert.rejects(client.chat({ ...input, headers: {} }), TypeError);
  await assert.rejects(client.chat({ ...input, model: "other" }), TypeError);
  assert.equal(client.remaining, 1);
});

test("one failed attempt spends one local slot and never exposes a credential", async (t) => {
  const key = "sk-fixture000001";
  const calls = t.mock.method(AbortSignal, "timeout", () =>
    AbortSignal.abort(),
  );
  const client = createNearDirectClient({ maxCalls: 1, apiKey: key });
  await assert.rejects(
    client.chat(input),
    (e) =>
      /No verified direct/.test(e.message) &&
      !e.message.includes(key) &&
      !e.cause,
  );
  await assert.rejects(client.chat(input), /call limit/);
  assert.equal(client.remaining, 0);
  assert.equal(calls.mock.callCount(), 1);
});

// Test-only key in a private temporary directory, removed before startup.
function certificate() {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-tls-"));
  let cert, key;
  try {
    const path = join(dir, "key.pem");
    cert = execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-subj",
        "/CN=localhost",
        "-days",
        "1",
        "-keyout",
        path,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    key = readFileSync(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const pin = createHash("sha256")
    .update(
      new X509Certificate(cert).publicKey.export({
        type: "spki",
        format: "der",
      }),
    )
    .digest("hex");
  return { cert, key, pin };
}

async function local(t, curve) {
  const { cert, key, pin } = certificate();
  const requests = [];
  const server = createServer(
    { cert, key, ecdhCurve: curve },
    async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      requests.push({
        body,
        authorization: req.headers.authorization,
        port: req.socket.remotePort,
      });
      if (req.url === "/redirect") res.writeHead(307, { location: "/other" });
      else res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    },
  );
  server.listen(0, "localhost");
  await once(server, "listening");
  const url = new URL("https://localhost:" + server.address().port);
  const session = hybridSession(AbortSignal.timeout(5000), cert);
  t.after(() => {
    session.close();
    server.closeAllConnections();
    server.close();
  });
  return { url, pin, requests, send: session.send };
}

const supported =
  process.versions.node.localeCompare("24.22.1", "en", { numeric: true }) >=
    0 && !/^25\./.test(process.versions.node);

test("TLS 1.3 requires a hybrid group. An X25519-only peer gets no HTTP bytes", async (t) => {
  const { url, pin, send, requests } = await local(t, "X25519");
  await assert.rejects(send(url, { limit: 100, pin, body: "ciphertext" }));
  assert.equal(requests.length, 0);
});

test(
  "hybrid TLS verifies the actual socket again before every authenticated send",
  { skip: !supported },
  async (t) => {
    const { url, pin, send, requests } = await local(t, group);
    assert.throws(() => send(url, { limit: 128, body: "never" }), /identity/);
    const proof = await send(url, { limit: 128 });
    assert.equal(proof.peerSpkiFingerprint, pin);
    const headers = { authorization: "Bearer fixture" };
    const result = await send(url, {
      limit: 128,
      pin,
      headers,
      body: "encrypted",
    });
    assert.equal(result.peerSpkiFingerprint, pin);
    assert.deepEqual(await result.response.json(), { ok: true });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].authorization, undefined);
    assert.equal(requests[0].port, requests[1].port);
    assert.equal(requests[1].authorization, "Bearer fixture");
    assert.equal(requests[1].body, "encrypted");
    await assert.rejects(
      send(url, { limit: 128, pin: "0".repeat(64), headers, body: "blocked" }),
    );
    assert.equal(requests.length, 2);
  },
);

test(
  "reject redirects and oversized direct responses without replay",
  { skip: !supported },
  async (t) => {
    const { url, pin, send, requests } = await local(t, group);
    await assert.rejects(
      send(new URL("/redirect", url), { limit: 128, pin, body: "one" }),
    );
    await assert.rejects(send(url, { limit: 5, pin, body: "two" }));
    assert.deepEqual(
      requests.map((r) => r.body),
      ["one", "two"],
    );
  },
);

test(
  "live public NEAR challenge requires pinned GPU, worker and hybrid TLS",
  { skip: process.env.QAVVI_TEST_NEAR_DIRECT !== "1" },
  async () => {
    const client = createNearDirectClient({ maxCalls: 1 });
    const evidence = await client.verify();
    assert.equal(evidence.model, client.model);
    assert.equal(evidence.group, "X25519MLKEM768");
    assert.equal(evidence.tls, "TLSv1.3");
    for (const name of ["spkiFingerprint", "composeHash", "signingPublicKey"])
      assert.match(evidence[name], /^[0-9a-f]{64}$/);
    assert.equal(client.remaining, 1);
  },
);

test("the direct relay isolates local keys and rejects mixed options without printing credentials", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "qavvi-home-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const localKey = await nearDirectKey(home);
  const other = await appKey({}, home);
  assert.ok(localKey !== other && localKey === (await nearDirectKey(home)));
  const fake = "sk-fakecredential";
  for (const args of [
    ["--limit", "0"],
    ["--limit", "101"],
    ["--model", "other"],
    ["--api-key", fake],
    ["--limit", "1", "--limit", "2"],
  ]) {
    const result = spawnSync(
      process.execPath,
      ["cli/near-direct.mjs", ...args],
      {
        env: { HOME: home, NEARAI_API_KEY: fake },
        encoding: "utf8",
        timeout: 5000,
      },
    );
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr.includes(fake), false);
  }
  const client = createNearDirectClient({ maxCalls: 1, apiKey: fake });
  await assert.rejects(
    client.chat({ messages: [{ role: "user", content: fake }] }),
    TypeError,
  );
  await assert.rejects(client.chat(input, AbortSignal.abort()), /cancelled/);
  assert.equal(client.remaining, 1);
});
test(
  "an unavailable negotiated-group report prevents even the first request",
  { skip: !supported },
  async (t) => {
    const { url, pin, send, requests } = await local(t, group);
    t.mock.method(TLSSocket.prototype, "getEphemeralKeyInfo", () => ({}));
    await assert.rejects(
      send(url, {
        limit: 128,
        pin,
        headers: { authorization: "Bearer fixture" },
      }),
    );
    assert.equal(requests.length, 0);
  },
);
