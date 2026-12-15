import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { openTranscriber } from "./transcriber.mjs";
import { revision } from "./assets.mjs";

// Generate a public pangram locally, never read a microphone or personal file.
// macOS say and eSpeak write mono 16-bit WAV files at different sample rates.
async function synthetic(t) {
  const dir = await mkdtemp(join(tmpdir(), "qavvi-voice-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "fixture.wav");
  const sentence = "The quick brown fox jumps over the lazy dog.";
  const candidates =
    process.platform === "darwin"
      ? [
          [
            "/usr/bin/say",
            "-v",
            "Samantha",
            "--data-format=LEI16@16000",
            "-o",
            path,
            sentence,
          ],
        ]
      : [
          ["espeak-ng", "-s", "138", "-w", path, sentence],
          ["espeak", "-s", "138", "-w", path, sentence],
        ];
  for (const [bin, ...args] of candidates) {
    const r = spawnSync(bin, args, { timeout: 10000 });
    if (r.error?.code === "ENOENT") continue;
    assert.equal(r.status, 0, "Could not synthesize the public test phrase.");
    const raw = await readFile(path);
    const fmt = raw.indexOf("fmt ") + 8;
    const start = raw.indexOf("data") + 8;
    assert.ok(fmt >= 8 && start >= 8);
    assert.equal(raw.readUInt16LE(fmt), 1);
    assert.equal(raw.readUInt16LE(fmt + 2), 1);
    assert.equal(raw.readUInt16LE(fmt + 14), 16);
    const rate = raw.readUInt32LE(fmt + 4);
    const length = raw.readUInt32LE(start - 4) / 2;
    const samples = new Float32Array(Math.floor((length * 16000) / rate));
    for (let i = 0; i < samples.length; i++) {
      samples[i] =
        raw.readInt16LE(start + 2 * Math.floor((i * rate) / 16000)) / 32768;
    }
    return samples;
  }
  t.skip("Install eSpeak or use macOS say for the synthetic speech check.");
}

test("a real English Whisper model recovers words from locally synthesized speech", async (t) => {
  const samples = await synthetic(t);
  if (!samples) return;
  const network = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network call."),
  );
  const engine = await openTranscriber();
  t.after(() => engine.close());
  const original = samples.slice();
  const result = await engine.transcribe(samples);
  assert.match(result, /fox.*(?:jump|over).*dog/i);
  assert.ok(
    ["quick", "brown", "fox", "over", "lazy", "dog"].filter((word) =>
      result.toLowerCase().includes(word),
    ).length >= 4,
  );
  assert.deepEqual(original, samples);
  assert.equal(network.mock.callCount(), 0);
});

test("silence is empty and malformed or out-of-range PCM never reaches the model", async (t) => {
  const engine = await openTranscriber();
  t.after(() => engine.close());
  for (const input of [
    null,
    "sample.wav",
    new Int16Array(16000),
    new Float32Array(15999),
    new Float32Array(480001),
    ...[NaN, Infinity, -1.1, 1.1].map((value) =>
      new Float32Array(16000).fill(value),
    ),
  ]) {
    await assert.rejects(engine.transcribe(input), TypeError);
  }
  assert.equal(await engine.transcribe(new Float32Array(16000)), "");
  assert.equal(await engine.transcribe(new Float32Array(480000)), "");
});

test("cancellation and shutdown invalidate in-flight work without affecting the next request", async (t) => {
  const engine = await openTranscriber();
  t.after(() => engine.close());
  const samples = new Float32Array(32000).map((_, i) => Math.sin(i / 20));
  await assert.rejects(engine.transcribe(samples, AbortSignal.abort()), {
    name: "AbortError",
  });
  const c = new AbortController();
  const task = engine.transcribe(samples, c.signal);
  const concurrent = engine.transcribe(samples);
  c.abort();
  await assert.rejects(concurrent, /busy/);
  await assert.rejects(task, { name: "AbortError" });
  assert.equal(await engine.transcribe(new Float32Array(16000)), "");
  const pending = engine.transcribe(samples);
  const closing = engine.close();
  await assert.rejects(pending, /unavailable/);
  await closing;
  await assert.rejects(engine.transcribe(samples), /unavailable/);
});

test("missing and tampered public assets fail closed without attempting downloads", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "qavvi-speech-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const path = join(home, ".cache", "qavvi", "whisper-tiny.en", revision);
  const url = new URL("./transcriber.mjs", import.meta.url).href;
  const check = () => {
    const child = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      globalThis.fetch=()=>process.exit(2);
      const {openTranscriber}=await import(${JSON.stringify(url)});
      try{const p=await openTranscriber();await p.close();process.exitCode=3}
      catch(e){if(!e.message.startsWith("Local transcription unavailable."))process.exitCode=4}
    `,
      ],
      {
        env: { HOME: home, USERPROFILE: home },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    assert.equal(child.status, 0);
    assert.equal(child.stdout, "");
    assert.equal(child.stderr, "");
  };
  check();
  await mkdir(path, { recursive: true });
  await writeFile(join(path, "config.json"), Buffer.alloc(2202));
  check();
});
