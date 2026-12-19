// Reduce a complete ordered data-shred capture to one independently verifiable
// batch. A caller selects the batch from their replay index. Searching for a
// payment ID in arbitrary payload bytes would not establish inclusion.
import { fields } from "./wire.js";
import { block } from "./finality-core.js";
import {
  inspectDataShred,
  verifyTransactionInclusion,
} from "./finality-inclusion.js";

export function createTransactionInclusion(input) {
  const {
    target,
    parentSlot,
    parentBlockId,
    dataShreds,
    firstShredIndex,
    wire,
  } = fields(input, [
    "target",
    "parentSlot",
    "parentBlockId",
    "dataShreds",
    "firstShredIndex",
    "wire",
  ]);
  const requested = fields(target, ["slot", "blockId", "shredVersion"]);
  const { slot, blockId, shredVersion } = requested;
  block({ slot, blockId });
  block({ slot: parentSlot, blockId: parentBlockId });
  if (
    !Array.isArray(dataShreds) ||
    !dataShreds.length ||
    dataShreds.length > 32768 ||
    dataShreds.length % 32 !== 0 ||
    !Number.isInteger(firstShredIndex) ||
    firstShredIndex < 0 ||
    firstShredIndex >= dataShreds.length ||
    firstShredIndex % 32 !== 0
  )
    throw Error("Expected a full slot of data shreds and a valid batch start.");
  let previousShred = null,
    complete = false;
  const fecRoots = [],
    batch = [];
  for (let i = 0; i < dataShreds.length; i++) {
    const bytes = Object.getOwnPropertyDescriptor(dataShreds, i)?.value;
    if (
      !(bytes instanceof Uint8Array) ||
      !ArrayBuffer.isView(bytes) ||
      !(bytes.buffer instanceof ArrayBuffer) ||
      bytes.byteLength !== 1203
    )
      throw Error("Expected a 1203-byte data shred.");
    const copy = new Uint8Array(bytes);
    const item = inspectDataShred(copy);
    if (
      item.slot !== slot ||
      item.shredVersion !== shredVersion ||
      item.index !== i ||
      item.lastInSlot !== (i === dataShreds.length - 1)
    )
      throw Error("Invalid or out-of-order data shred.");
    if (i % 32 === 0) fecRoots.push(item.fecRoot);
    else if (fecRoots.at(-1) !== item.fecRoot)
      throw Error("Inconsistent FEC roots in capture.");
    if (i === firstShredIndex - 1)
      previousShred = btoa(String.fromCharCode(...copy));
    if (i >= firstShredIndex && !complete) {
      batch.push(btoa(String.fromCharCode(...copy)));
      complete = item.batchComplete;
    }
  }
  const proof = Object.freeze({
    parentSlot,
    parentBlockId,
    fecRoots: Object.freeze(fecRoots),
    dataShreds: Object.freeze(batch),
    previousShred,
  });
  verifyTransactionInclusion(proof, requested, wire);
  return proof;
}
