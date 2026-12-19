// Qavvi file/pipe framing only. Leave datagram and vote validation to the SDK.
function checkLength(length) {
  if (length !== 336 && length !== 1156)
    throw Error("Invalid finality frame length.");
}

export function encodeFinalityFrame(datagram) {
  if (!(datagram instanceof Uint8Array))
    throw TypeError("Expected finality datagram bytes.");
  checkLength(datagram.length);
  const frame = new Uint8Array(2 + datagram.length);
  new DataView(frame.buffer).setUint16(0, datagram.length, true);
  frame.set(datagram, 2);
  return frame;
}

export async function* readFinalityFrames(stream) {
  const header = new Uint8Array(2);
  const view = new DataView(header.buffer);
  let buffer = header;
  let used = 0;
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array))
      throw TypeError("Expected finality capture bytes.");
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(buffer.length - used, chunk.length - offset);
      buffer.set(chunk.subarray(offset, offset + take), used);
      used += take;
      offset += take;
      if (used !== buffer.length) continue;
      used = 0;
      if (buffer === header) {
        const length = view.getUint16(0, true);
        checkLength(length);
        buffer = new Uint8Array(length);
      } else {
        yield buffer;
        buffer = header;
      }
    }
  }
  if (buffer !== header || used) throw Error("Truncated finality frame.");
}
