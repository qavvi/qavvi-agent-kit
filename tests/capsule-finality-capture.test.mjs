import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Readable } from "node:stream";
import { test } from "node:test";
import {
  encodeFinalityFrame,
  readFinalityFrames,
} from "../src/capsules/finality-capture.js";

const datagrams = [336, 1156, 336].map((length, index) =>
  Uint8Array.from({ length }, (_, i) => i + index),
);
const capture = Buffer.concat(datagrams.map(encodeFinalityFrame));

async function collect(stream) {
  const out = [];
  for await (const packet of readFinalityFrames(stream)) out.push(packet);
  return out;
}

test("capture uses a two-byte LE length and copies each datagram", () => {
  for (const [size, prefix] of [
    [336, [0x50, 1]],
    [1156, [0x84, 4]],
  ]) {
    const packet = Buffer.alloc(size, 19);
    const encoded = encodeFinalityFrame(packet);
    packet.fill(0);
    assert.deepEqual(
      encoded,
      Uint8Array.from([...prefix, ...Array(size).fill(19)]),
    );
  }
  for (const size of [0, 335, 337, 1155, 1157, 65536 + 336])
    assert.throws(() => encodeFinalityFrame(new Uint8Array(size)), /length/);
  assert.throws(() => encodeFinalityFrame(new Uint16Array(336)), TypeError);
});

test("file and pipe reads can split headers and payloads or reuse one buffer", async () => {
  assert.deepEqual(await collect([capture]), datagrams);
  assert.deepEqual(await collect([new Uint8Array()]), []);
  for (const width of [1, 2, 337, 338, 339, 1158]) {
    async function* source() {
      const buffer = Buffer.alloc(width + 2);
      for (let i = 0; i < capture.length; i += width) {
        const size = capture.copy(buffer, 1, i, i + width);
        yield buffer.subarray(1, 1 + size);
        buffer.fill(0);
      }
    }
    assert.deepEqual(await collect(source()), datagrams);
  }
  assert.deepEqual(
    await collect(Readable.from([capture.subarray(0, 1), capture.subarray(1)])),
    datagrams,
  );
});

test("rejects corrupt lengths before reading any payload and rejects partial EOF", async () => {
  for (const size of [0, 1, 335, 337, 1155, 1157, 0xffff]) {
    function* bad() {
      yield capture;
      yield Uint8Array.of(size, size >> 8);
      assert.fail("Read beyond invalid length");
    }
    await assert.rejects(collect(bad()), /Invalid finality frame length/);
  }
  for (const end of [1, 2, 337, 339, 340, 1495, capture.length - 1])
    await assert.rejects(collect([capture.subarray(0, end)]), /Truncated/);
  await assert.rejects(collect([new Uint16Array(1)]), TypeError);
});

test("stopping after one datagram closes the source without draining it", async () => {
  let closed = false;
  function* source() {
    try {
      yield capture;
      assert.fail("Read beyond the first chunk");
    } finally {
      closed = true;
    }
  }
  for await (const packet of readFinalityFrames(source())) {
    assert.deepEqual(packet, datagrams[0]);
    break;
  }
  assert.equal(closed, true);
});

test("the demo datagrams survive a browser Blob stream round trip", async () => {
  const { proofs } = JSON.parse(
    readFileSync(
      new URL("../examples/solana/finality-demo/bundle.json", import.meta.url),
      "utf8",
    ),
  );
  const packets = proofs.flatMap(({ chunks }) =>
    chunks.map((s) => new Uint8Array(Buffer.from(s, "base64"))),
  );
  const blob = new Blob(packets.map(encodeFinalityFrame));
  assert.deepEqual(await collect(blob.stream()), packets);
});
