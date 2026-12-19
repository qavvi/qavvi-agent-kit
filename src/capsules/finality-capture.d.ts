/** Qavvi capture format. Prefix a 336 or 1156 byte datagram with its u16 LE length. */
export function encodeFinalityFrame(datagram: Uint8Array): Uint8Array;

/** Decode a file or pipe into owned datagrams. Throws on invalid or truncated
 * framing. Pass the datagrams to a watcher for validation. */
export function readFinalityFrames(
  stream: AsyncIterable<Uint8Array> | Iterable<Uint8Array>,
): AsyncGenerator<Uint8Array>;
