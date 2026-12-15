import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  lstat,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairedWorker } from "../examples/self-hosted/worker.mjs";
import { sealRequest, openResponse, verifyEvidence } from "../src/sealed.mjs";

const origin = "https://qavvi.xyz";
const model = "local/qwen:small";
const manifestPath =
  "/api/sealed/v1/manifest?model=" + encodeURIComponent(model);
const postPath = "/api/sealed/v1/completions";
const message = { role: "user", content: "How do I make cold brew?" };
const answer = "Steep in the refrigerator.";
const random = () => randomBytes(32).toString("hex");

async function listen(server, t) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await once(server, "close");
  });
  return server.address().port;
}

async function fixture(t) {
  const prompts = [];
  const llama = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    prompts.push({
      headers: req.headers,
      path: req.url,
      data: JSON.parse(text),
    });
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: answer },
            finish_reason: "stop",
          },
        ],
      }),
    );
  });
  const llamaPort = await listen(llama, t);
  const { server, pairing, fingerprint } = await createPairedWorker({
    model,
    llamaPort,
  });
  const port = await listen(server, t);
  const token = pairing.split(":")[2];
  assert.ok(/^[0-9a-f]{64}$/.test(token));
  assert.ok(pairing === ["qavvi-pair-v1", fingerprint, token, model].join(":"));
  function auth(method, path, body = "", nonce = random()) {
    const tag = createHmac("sha256", Buffer.from(token, "hex"))
      .update(["qavvi-pair-v1", nonce, method, path, body].join("\n"))
      .digest("hex");
    return "Qavvi " + nonce + "." + tag;
  }
  const base = "http://127.0.0.1:" + port;
  async function get(authorization = auth("GET", manifestPath), headers = {}) {
    return fetch(base + manifestPath, {
      headers: { origin, authorization, ...headers },
    });
  }
  async function post(body, authorization = auth("POST", postPath, body)) {
    return fetch(base + postPath, {
      method: "POST",
      headers: { origin, authorization, "content-type": "application/json" },
      body,
    });
  }
  async function prepare(content = message.content) {
    const res = await get();
    assert.equal(res.status, 200);
    const manifest = await res.json();
    assert.equal(manifest.mode, "private-worker");
    const { request, session } = await sealRequest(manifest, fingerprint, {
      messages: [{ role: "user", content }],
      max_tokens: 60,
    });
    return { wire: JSON.stringify({ manifest, request }), session, manifest };
  }
  return {
    base,
    auth,
    get,
    post,
    prepare,
    token,
    prompts,
    fingerprint,
    pairing,
  };
}

test("only the trusted page and explicit preflight fields are admitted", async (t) => {
  const { base, get, auth } = await fixture(t);
  const signed = { authorization: auth("GET", manifestPath) };
  const noOrigin = await fetch(base + manifestPath, {
    headers: { ...signed, "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal(noOrigin.status, 403);
  const local = await fetch(base + manifestPath, { headers: signed });
  assert.equal(local.status, 200);
  assert.equal(local.headers.has("access-control-allow-origin"), false);

  const preflight = (path, method, headers = {}) =>
    fetch(base + path, {
      method: "OPTIONS",
      headers: {
        Origin: origin,
        "Access-Control-Request-Method": method,
        "Access-Control-Request-Headers": "authorization, content-type",
        "Access-Control-Request-Private-Network": "true",
        ...headers,
      },
    });
  for (const [path, method] of [
    [manifestPath, "GET"],
    [postPath, "POST"],
  ]) {
    for (const allowed of [
      origin,
      "https://chat.qavvi.xyz",
      "https://www.qavvi.xyz",
    ]) {
      const res = await preflight(path, method, { Origin: allowed });
      assert.equal(res.status, 204);
      assert.equal(res.headers.get("access-control-allow-origin"), allowed);
      assert.equal(res.headers.get("access-control-allow-methods"), method);
      assert.equal(
        res.headers.get("access-control-allow-private-network"),
        "true",
      );
      assert.equal(res.headers.has("access-control-allow-credentials"), false);
    }
    const denied = await preflight(path, method, {
      Origin: "https://qavvi.xyz.invalid",
    });
    assert.equal(denied.status, 403);
    assert.equal(denied.headers.has("access-control-allow-origin"), false);
    assert.equal(
      (
        await preflight(path, method, {
          "Access-Control-Request-Headers": "authorization,x-other",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await preflight(path, method, {
          "Access-Control-Request-Headers": "content-type",
        })
      ).status,
      403,
    );
  }
  assert.equal((await fetch(base + manifestPath)).status, 401);
  assert.equal((await get(undefined, { origin: "null" })).status, 403);
  assert.equal((await get(undefined, { cookie: "id=0" })).status, 403);
  assert.equal(
    (await fetch(base + manifestPath + "&extra=true", { headers: { origin } }))
      .status,
    400,
  );
  const badHost = await new Promise((resolve, reject) => {
    request(
      base + manifestPath,
      { headers: { origin, host: "other.invalid" } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    )
      .once("error", reject)
      .end();
  });
  assert.equal(badHost, 403);
});

test("pairing MAC binds the exact method, path, nonce and body and rejects bearer or reused credentials", async (t) => {
  const { auth, get, token, post, prepare, prompts } = await fixture(t);
  for (const header of [
    "",
    "Bearer " + token,
    "Qavvi " + random() + "." + random(),
    auth("GET", manifestPath + "&other=1"),
    auth("POST", manifestPath),
    auth("GET", manifestPath, " "),
  ]) {
    assert.equal((await get(header)).status, 401);
  }
  const nonce = random();
  const valid = auth("GET", manifestPath, "", nonce);
  assert.equal((await get(valid)).status, 200);
  assert.equal((await get(valid)).status, 409);
  const { wire } = await prepare();
  assert.equal((await post(wire, "Bearer " + token)).status, 401);
  assert.equal(
    (await post(wire, auth("POST", postPath, wire, nonce))).status,
    409,
  );
  const signed = auth("POST", postPath, wire);
  assert.equal((await post(wire + " ", signed)).status, 401);
  assert.equal((await post("x".repeat(150 * 1024 + 1), signed)).status, 413);
  assert.equal(prompts.length, 0);
  const attempts = await Promise.all([post(wire, signed), post(wire, signed)]);
  assert.deepEqual(attempts.map((res) => res.status).sort(), [200, 409]);
  assert.equal(prompts.length, 1);
});

test("one signed exchange reaches only the local model and returns a verified encrypted reply", async (t) => {
  const { prepare, post, prompts, fingerprint, token } = await fixture(t);
  const { wire, session, manifest } = await prepare();
  const changed = JSON.parse(wire);
  changed.request.ciphertext = changed.request.ciphertext.slice(4);
  assert.equal((await post(JSON.stringify(changed))).status, 400);
  assert.equal(
    (await post(JSON.stringify({ messages: [message] }))).status,
    400,
  );
  assert.equal(prompts.length, 0);
  const response = await post(wire);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), origin);
  const encrypted = await response.text();
  assert.ok(!encrypted.includes(answer) && !encrypted.includes(token));
  const { payload, evidence } = await openResponse(
    session,
    JSON.parse(encrypted),
  );
  assert.equal(await verifyEvidence(evidence, fingerprint), true);
  assert.equal(payload.choices[0].message.content, answer);
  assert.equal(evidence.receipt.mode, "private-worker");
  const again = await sealRequest(manifest, fingerprint, {
    messages: [message],
  });
  assert.equal(
    (await post(JSON.stringify({ manifest, request: again.request }))).status,
    400,
  );
  assert.equal(prompts.length, 1);
  const [called] = prompts;
  assert.equal(called.path, "/v1/chat/completions");
  assert.deepEqual(called.data, {
    model,
    messages: [message],
    max_tokens: 60,
    stream: false,
  });
  assert.equal(called.headers.authorization, undefined);
  assert.equal(called.headers.origin, undefined);
});

test("a new process rejects prior pairing, ciphertext and accidental sharing of pairing contents", async (t) => {
  const old = await fixture(t);
  const fresh = await fixture(t);
  assert.notEqual(old.fingerprint, fresh.fingerprint);
  assert.equal((await fresh.get(old.auth("GET", manifestPath))).status, 401);
  assert.equal((await fresh.post((await old.prepare()).wire)).status, 400);
  for (const content of [old.pairing, fresh.token]) {
    assert.equal(
      (await fresh.post((await fresh.prepare(content)).wire)).status,
      400,
    );
  }
  assert.equal(old.prompts.length + fresh.prompts.length, 0);
});

// Exercise the actual CLI lifecycle without contending with someone's
// running worker. Assert its intended binding before using a free test port.
function launch(file) {
  const script = `
    import { Server } from "node:net";
    const listen = Server.prototype.listen;
    Server.prototype.listen = function(port,host) {
      if (port !== 8789 || host !== "127.0.0.1") throw Error();
      return listen.call(this,0,host);
    };
    process.argv.splice(1,0,"private-worker.mjs");
    await import("./cli/private-worker.mjs");
  `;
  const child = spawn(
    process.execPath,
    ["--input-type=module", "-e", script, "--", "--pair-file", file],
    {
      cwd: new URL("../", import.meta.url),
      env: { ...process.env, QAVVI_MODEL: model, QAVVI_LLAMA_PORT: "8080" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let text = "";
  const record = (chunk) => (text += chunk);
  child.stdout.on("data", record);
  child.stderr.on("data", record);
  const done = once(child, "close");
  return { child, done, logs: () => text };
}

test(
  "CLI creates one owner-only secret file, never prints it or overwrites another file, and cleans up on exit",
  {
    skip: !process.getuid,
    timeout: 20000,
  },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "qavvi-private-worker-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "worker.pair");
    for (const replace of [false, true]) {
      const { child, done, logs } = launch(file);
      t.after(() => child.kill());
      const started = await Promise.race([
        once(child.stdout, "data").then(() => true),
        done.then(() => false),
      ]);
      assert.ok(started);
      assert.equal((await lstat(file)).mode & 0o777, 0o600);
      const pair = await readFile(file, "utf8");
      assert.ok(logs().includes("Worker fingerprint " + pair.split(":")[1]));
      assert.ok(
        /^qavvi-pair-v1:[a-f0-9]{64}:[a-f0-9]{64}:local\/qwen:small$/.test(
          pair,
        ),
      );
      const second = launch(file);
      t.after(() => second.child.kill());
      assert.equal((await second.done)[0], 1);
      assert.ok((await readFile(file, "utf8")) === pair);
      if (replace) {
        await rename(file, file + ".old");
        await writeFile(file, "leave me");
      }
      child.kill("SIGTERM");
      assert.equal((await done)[0], 0);
      assert.ok(
        !logs().includes(pair.split(":")[2]) &&
          !second.logs().includes(pair.split(":")[2]),
      );
      if (replace) assert.equal(await readFile(file, "utf8"), "leave me");
      else await assert.rejects(lstat(file), { code: "ENOENT" });
    }
  },
);
