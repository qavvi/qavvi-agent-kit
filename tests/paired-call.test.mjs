import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import {
  chmod,
  lstat,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPairedWorker } from "../examples/self-hosted/worker.mjs";
import { verifyEvidence } from "../src/sealed.mjs";

const prompt =
  "Explain this sentence in plain English.\nThis test uses a fresh key.\n";
const answer = "Each test uses its own key.";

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

async function fixture(t, reply = answer) {
  const model = "qwen3-0.6b";
  const requests = [];
  const llama = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    requests.push(JSON.parse(text));
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        model,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: reply },
            finish_reason: "stop",
          },
        ],
      }),
    );
  });
  const worker = await createPairedWorker({
    llamaPort: await listen(llama, t),
  });
  const port = await listen(worker.server, t);
  const dir = await mkdtemp(join(tmpdir(), "qavvi-paired-call-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pair = join(dir, "worker.pair");
  const input = join(dir, "notes.txt");
  const out = join(dir, "receipt.json");
  await writeFile(pair, worker.pairing, { mode: 0o600 });
  await writeFile(input, prompt);
  // Exercise the CLI against an isolated worker. Intercept only the port,
  // leaving the real MAC, key exchange and signed reply path unchanged.
  async function run() {
    const script = `
      const original = globalThis.fetch;
      globalThis.fetch = (url, init) => {
        const target = new URL(url);
        if (target.origin !== "http://127.0.0.1:8789") throw Error();
        target.port = "${port}";
        return original(target, init);
      };
      process.argv.splice(1,0,"paired-call.mjs");
      await import("./cli/paired-call.mjs");
    `;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        script,
        "--",
        "--pair-file",
        pair,
        "--input",
        input,
        "--out",
        out,
      ],
      {
        cwd: new URL("../", import.meta.url),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "",
      stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const [code] = await once(child, "close");
    const output = stdout + stderr;
    assert.ok(
      !output.includes(prompt) &&
        !output.includes(worker.pairing.split(":")[2]),
    );
    if (code) assert.ok(!stdout && !stderr.includes(reply));
    return { code, stdout };
  }
  return { pair, input, out, run, requests, worker };
}

test(
  "paired CLI prints just the verified answer and reserves a private receipt before calling",
  { skip: !process.getuid },
  async (t) => {
    const { run, worker, requests, out } = await fixture(t);
    const result = await run();
    assert.equal(result.code, 0);
    assert.equal(result.stdout, answer + "\n");
    assert.equal((await lstat(out)).mode & 0o777, 0o600);
    const record = await readFile(out, "utf8");
    assert.ok(
      !record.includes(answer) && !record.includes("Explain this sentence"),
    );
    assert.equal(
      await verifyEvidence(JSON.parse(record), worker.fingerprint),
      true,
    );
    assert.equal((await run()).code, 1);
    assert.equal(await readFile(out, "utf8"), record);
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0].messages, [{ role: "user", content: prompt }]);
  },
);

test(
  "paired CLI refuses insecure pairing files, bad pins, symlinks and malformed text",
  { skip: !process.getuid },
  async (t) => {
    const { run, worker, pair, input, out, requests } = await fixture(t);
    await chmod(pair, 0o644);
    assert.equal((await run()).code, 1);
    await chmod(pair, 0o600);
    await writeFile(
      pair,
      worker.pairing.replace(worker.fingerprint, "0".repeat(64)),
    );
    assert.equal((await run()).code, 1);
    await writeFile(pair, worker.pairing);
    await writeFile(input, Buffer.from([0xff]));
    assert.equal((await run()).code, 1);
    await writeFile(input, worker.pairing);
    assert.equal((await run()).code, 1);
    await writeFile(input, prompt);
    await rm(pair);
    await writeFile(pair + ".original", worker.pairing, { mode: 0o600 });
    await symlink(pair + ".original", pair);
    assert.equal((await run()).code, 1);
    assert.equal(requests.length, 0);
    await assert.rejects(lstat(out), { code: "ENOENT" });
  },
);

test(
  "unsafe terminal control characters never print or cause a retry",
  { skip: !process.getuid },
  async (t) => {
    const { run, out, requests } = await fixture(t, "\x1b[2J");
    assert.equal((await run()).code, 1);
    assert.equal(requests.length, 1);
    await assert.rejects(lstat(out), { code: "ENOENT" });
  },
);
