import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "node:stream";
import {
  transcriptionModel,
  transcriptionResponse as respond,
  validateWav,
} from "../src/relay/transcription.mjs";

const model = "qavvi/whisper-tiny-en";
const filename = "private-note.wav";
const boundary = "upload-test";
function header(label, size) {
  const data = Buffer.alloc(8);
  data.write(label);
  data.writeUInt32LE(size, 4);
  return data;
}
const fmt = Buffer.from("01000100803e0000007d000002001000", "hex");
const chunk = (label, data) =>
  Buffer.concat([
    header(label, data.length),
    data,
    Buffer.alloc(data.length % 2),
  ]);
const wave = (...chunks) => {
  const body = Buffer.concat([Buffer.from("WAVE"), ...chunks]);
  return Buffer.concat([header("RIFF", body.length), body]);
};
const format = chunk("fmt ", fmt);
function wav(n = 16000) {
  const data = Buffer.alloc(2 * n);
  data.writeInt16LE(-32768, 0);
  data.writeInt16LE(32767, 2);
  data.writeInt16LE(-16384, 4);
  return wave(format, chunk("data", data));
}
function part(name, contents, extra = "", headers = "") {
  return Buffer.concat([
    Buffer.from(
      "--" +
        boundary +
        '\r\nContent-Disposition: form-data; name="' +
        name +
        '"' +
        extra +
        headers +
        "\r\n\r\n",
    ),
    Buffer.from(contents),
    Buffer.from("\r\n"),
  ]);
}
const upload = (audio = wav(), mime = "audio/wav") =>
  part(
    "file",
    audio,
    '; filename="' + filename + '"',
    "\r\nContent-Type: " + mime,
  );
const field = part("model", model);
const multipart = (...parts) =>
  Buffer.concat([...parts, Buffer.from("--" + boundary + "--\r\n")]);
const valid = multipart(field, upload());
const type = 'multipart/form-data; boundary="' + boundary + '"';
function req(body = valid, headers = { "content-type": type }) {
  return Object.assign(
    Readable.from([body.subarray(0, 12), body.subarray(12)]),
    { headers },
  );
}
const transcriber = { transcribe: async () => "" };

test("mono PCM bytes are decoded into normalized samples at both duration bounds", () => {
  assert.deepEqual(transcriptionModel, {
    id: model,
    type: "transcription",
    object: "model",
    owned_by: "local",
  });
  const file = wav();
  const view = Buffer.concat([Buffer.alloc(11), file]).subarray(11);
  const samples = validateWav(view);
  assert.ok(samples instanceof Float32Array);
  assert.equal(samples.length, 16000);
  assert.deepEqual([...samples.slice(0, 4)], [-1, 32767 / 32768, -0.5, 0]);
  assert.equal(validateWav(Uint8Array.from(wav(480000))).length, 480000);
  assert.equal(
    validateWav(
      wave(
        format,
        chunk("JUNK", Buffer.of(1)),
        chunk("FLLR", Buffer.alloc(32)),
        chunk("LIST", Buffer.from("INFO")),
        chunk("data", Buffer.alloc(32000)),
      ),
    ).length,
    16000,
  );
});

test("rejects malformed, truncated, conflicting and unsupported WAV containers", () => {
  const data = chunk("data", Buffer.alloc(32000));
  for (const file of [
    null,
    {},
    Buffer.alloc(0),
    Buffer.alloc(1048577),
    wav(15999),
    wav(480001),
    wav().subarray(0, 50),
    wave(format),
    wave(data),
    wave(data, format),
    wave(format, format, data),
    wave(format, data, data),
    wave(format, chunk("data", Buffer.alloc(32001))),
    wave(format, chunk("LIST", Buffer.from("wavl")), data),
    wave(format, header("data", 0xffffffff)),
    wave(format, data, Buffer.alloc(3)),
    wave(format, data, header("JUNK", 1), Buffer.of(0)),
  ]) {
    assert.throws(() => validateWav(file), TypeError);
  }
  for (const index of [0, 4, 8, 12, 16, 20, 22, 24, 28, 32, 34, 36, 40]) {
    const file = wav();
    file[index] ^= 0x80;
    assert.throws(() => validateWav(file), TypeError);
  }
});

test("accepts standard FormData and forwards only samples and the cancellation signal", async (t) => {
  const calls = t.mock.method(globalThis, "fetch", async () => {
    throw Error("No network");
  });
  const form = new FormData();
  form.set("file", new Blob([wav()], { type: "audio/wav" }), filename);
  form.set("model", model);
  form.set("language", "en");
  form.set("response_format", "json");
  const wire = new Response(form);
  const body = Buffer.from(await wire.arrayBuffer());
  const signal = new AbortController().signal;
  let captured;
  const output = await respond(
    req(body, {
      "content-type": wire.headers.get("content-type"),
      "content-length": String(body.length),
    }),
    {
      async transcribe(...args) {
        assert.equal(args.length, 2);
        assert.strictEqual(args[1], signal);
        captured = args[0];
        assert.equal(captured[0], -1);
        return "Local transcript";
      },
    },
    signal,
  );
  assert.deepEqual(output, { text: "Local transcript" });
  assert.ok(captured.every((n) => n === 0));
  assert.deepEqual(await respond(req(), transcriber), { text: "" });
  assert.equal(calls.mock.callCount(), 0);
});

test("invalid fields, duplicate headers, trailing data and ambiguous parts fail without a processor call", async (t) => {
  const fn = t.mock.fn();
  const file = upload();
  const duplicate = part(
    "model",
    model,
    "",
    '\r\nContent-Disposition: form-data; name="model"',
  );
  for (const body of [
    multipart(field),
    multipart(file),
    multipart(file, field, field),
    multipart(file, file, field),
    multipart(file, part("model", "unknown")),
    multipart(file, field, part("language", "de")),
    multipart(file, field, part("response_format", "text")),
    multipart(file, field, part("prompt", "private")),
    multipart(file, field, part("language", "en"), part("language", "en")),
    multipart(file, duplicate),
    multipart(field, part("file", wav())),
    multipart(field, upload(wav(), "audio/mpeg")),
    multipart(field, upload(wav(), "audio/wav\r\nContent-Type: audio/wav")),
    multipart(
      field,
      upload(wav(), "audio/wav\r\nContent-Transfer-Encoding: base64"),
    ),
    multipart(field, upload(Buffer.from("private"))),
    multipart(file, part("model", model, '; name="prompt"')),
    valid.subarray(0, -4),
    Buffer.concat([valid, Buffer.from("junk")]),
    Buffer.concat([Buffer.of(0), valid]),
  ])
    await assert.rejects(respond(req(body), { transcribe: fn }), TypeError);
  assert.equal(fn.mock.callCount(), 0);
});

test("declared and streamed body limits, conflicting lengths, duplicate types and aborts are enforced", async () => {
  for (const headers of [
    { "content-type": "application/json" },
    { "content-type": type + "; boundary=other" },
    { "content-length": "1048577" },
    { "content-length": "0" },
    { "content-length": String(valid.length - 1) },
    { "content-length": String(valid.length + 1) },
    { "content-length": String(valid.length), "transfer-encoding": "chunked" },
    { "content-encoding": "gzip" },
    { "transfer-encoding": "gzip" },
  ]) {
    await assert.rejects(
      respond(req(valid, { "content-type": type, ...headers }), transcriber),
      TypeError,
    );
  }
  await assert.rejects(
    respond(req(Buffer.alloc(1048577)), transcriber),
    TypeError,
  );
  const duplicate = req();
  duplicate.headersDistinct = { "content-type": [type, type] };
  await assert.rejects(respond(duplicate, transcriber), TypeError);
  const controller = new AbortController();
  const task = {
    async transcribe() {
      controller.abort(filename);
      return "stale";
    },
  };
  for (let i = 0; i < 2; i++)
    await assert.rejects(
      respond(req(), task, controller.signal),
      (e) => e.name === "AbortError" && !e.message.includes(filename),
    );
});

test("invalid model replies and processor exceptions produce a generic error", async () => {
  for (const result of [
    null,
    {},
    1,
    "\u0000",
    "\ud800",
    "x".repeat(8193),
    Error(filename),
    TypeError(filename),
  ]) {
    await assert.rejects(
      respond(req(), {
        async transcribe() {
          if (result instanceof Error) throw result;
          return result;
        },
      }),
      (e) =>
        e.constructor === Error && e.message === "Local transcription failed.",
    );
  }
});
