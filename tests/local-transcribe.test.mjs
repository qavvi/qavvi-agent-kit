import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import {
  access,
  chmod,
  link,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { transcriptionResponse } from "../src/relay/transcription.mjs";
import { transcribe } from "../examples/local-transcribe.mjs";

// One second of synthetic silence.
function silence() {
  const wav = Buffer.alloc(32044);
  wav.write("RIFF");
  wav.writeUInt32LE(32036, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(32000, 40);
  return wav;
}

async function setup(t) {
  const home = await mkdtemp(join(tmpdir(), "qavvi-audio-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const input = join(home, "private-meeting.wav"),
    output = join(home, "private-transcript.txt");
  await writeFile(input, silence());
  const key = randomBytes(32).toString("hex");
  const config = {
    status: 200,
    execution: ["local"],
    data: { text: "synthetic words" },
  };
  const calls = [];
  t.mock.method(http, "request", (url, options, callback) => {
    const req = new EventEmitter();
    req.end = (body) => {
      calls.push({ url, options, body: Buffer.from(body) });
      const response = Readable.from([
        Buffer.from(JSON.stringify(config.data)),
      ]);
      response.statusCode = config.status;
      response.headers = {
        "content-type": "application/json; charset=utf-8",
        location: "https://example.invalid",
      };
      response.headersDistinct = { "x-qavvi-execution": config.execution };
      callback(response);
    };
    return req;
  });
  const run = (env = { QAVVI_LOCAL_KEY: key }) =>
    transcribe(input, output, env, home);
  return { home, input, output, config, key, calls, run };
}

test("local transcription sends only synthetic filename and WAV to the authenticated loopback endpoint", async (t) => {
  const { run, key, calls, input, output } = await setup(t);
  const clip = silence();
  clip.writeInt16LE(-32768, 44);
  clip.writeInt16LE(32767, 46);
  const metadata = Buffer.from("private-meeting.wav!");
  const ancillary = Buffer.alloc(8);
  ancillary.write("iXML");
  ancillary.writeUInt32LE(metadata.length, 4);
  const source = Buffer.concat([clip, ancillary, metadata]);
  source.writeUInt32LE(source.length - 8, 4);
  await writeFile(input, source);
  await run();
  assert.equal(calls.length, 1);
  const [{ url, options, body }] = calls;
  assert.equal(url, "http://127.0.0.1:4107/v1/audio/transcriptions");
  assert.equal(options.method, "POST");
  assert.equal(options.agent, false);
  assert.equal(options.headers.Authorization, "Bearer " + key);
  assert.equal(body.byteLength, options.headers["Content-Length"]);
  assert(!body.includes("private-meeting"));
  const data = await new Response(body, {
    headers: { "content-type": options.headers["Content-Type"] },
  }).formData();
  assert.deepEqual([...data.keys()], ["model", "file"]);
  assert.equal(data.get("model"), "qavvi/whisper-tiny-en");
  const file = data.get("file");
  assert.equal(file.name, "audio.wav");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), clip);
  const req = Readable.from([body]);
  req.headers = {
    "content-type": options.headers["Content-Type"],
    "content-length": String(body.length),
  };
  const parsed = await transcriptionResponse(req, {
    async transcribe(samples) {
      assert.equal(samples.length, 16000);
      assert.equal(samples[0], -1);
      assert.equal(samples[1], 32767 / 32768);
      return "synthetic words";
    },
  });
  assert.deepEqual(parsed, { text: "synthetic words" });
  assert.equal(await readFile(output, "utf8"), "synthetic words");
  assert.equal((await stat(output)).mode & 0o777, 0o600);
  await assert.rejects(run());
  assert.equal(calls.length, 1);
});

test("relay key must already exist and be owner-only, private and unlinked", async (t) => {
  const { home, key, run, calls, config, output } = await setup(t);
  const dir = join(home, ".qavvi"),
    file = join(dir, "relay.key"),
    other = join(home, "other");
  await assert.rejects(run({}));
  await assert.rejects(access(dir));
  await mkdir(dir, { mode: 0o700 });
  await writeFile(file, key + "\n", { mode: 0o600 });
  await assert.rejects(run({ QAVVI_LOCAL_KEY: "wrong" }));
  await chmod(dir, 0o755);
  await assert.rejects(run({}));
  await chmod(dir, 0o700);
  await chmod(file, 0o644);
  await assert.rejects(run({}));
  await chmod(file, 0o600);
  await link(file, other);
  await assert.rejects(run({}));
  await rm(other);
  assert.equal(calls.length, 0);
  config.data = { text: "" };
  await run({});
  assert.equal((await stat(output)).size, 0);
});

test("no redirects or unverified results create files", async (t) => {
  const { run, calls, config, output } = await setup(t);
  config.status = 307;
  await assert.rejects(run());
  assert.equal(calls.length, 1);
  config.status = 200;
  for (const execution of [[], ["hosted"], ["local", "local"]]) {
    config.execution = execution;
    await assert.rejects(run());
  }
  config.execution = ["local"];
  config.data = { text: 17 };
  await assert.rejects(run());
  await assert.rejects(access(output));
});

test("invalid or oversized files and symlinks fail before dispatch", async (t) => {
  const { input, output, calls, run } = await setup(t);
  await symlink(input, output);
  await assert.rejects(run());
  await rm(output);
  await writeFile(input, Buffer.alloc(1024 * 1024 + 1));
  await assert.rejects(run());
  await writeFile(input, "invalid");
  await assert.rejects(run());
  assert.equal(calls.length, 0);
});
