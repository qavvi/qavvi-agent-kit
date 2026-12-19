// Assemble evidence only from replay inputs and captured bytes. No RPC or
// callback supplies a verification result. All inputs are read before yielding.
import { address, fields } from "./wire.js";
import { block, createFinalityEngine } from "./finality-core.js";
import { createFinalityObserver } from "./finality-observer.js";
import { readFinalityFrames } from "./finality-capture.js";
import { createTransactionInclusion } from "./finality-builder.js";
import { verifyConsensusTransaction } from "./consensus.js";

function check(ok, message) {
  if (!ok) throw Error(message);
}

function copy(bytes, limit) {
  check(
    bytes instanceof Uint8Array &&
      ArrayBuffer.isView(bytes) &&
      bytes.buffer instanceof ArrayBuffer &&
      bytes.byteLength > 0 &&
      bytes.byteLength <= limit,
    "Expected a bounded capture or signed transaction.",
  );
  return new Uint8Array(bytes);
}

function snapshotList(array, max, read) {
  check(
    Array.isArray(array) &&
      array.length > 0 &&
      array.length <= max &&
      Reflect.ownKeys(array).length === array.length + 1,
    "Invalid ancestry array.",
  );
  return Array.from({ length: array.length }, (_, i) =>
    read(Object.getOwnPropertyDescriptor(array, i)?.value),
  );
}

function metadata(input) {
  const basic = ["parentSlot", "parentBlockId", "firstShredIndex"];
  if (!Object.hasOwn(input, "descendant"))
    return { batch: fields(input, basic), ancestry: {} };
  const { descendant, links, ...batch } = fields(input, [
    ...basic,
    "descendant",
    "links",
  ]);
  let total = 0;
  const path = snapshotList(links, 65536, (row) => {
    const item = fields(row, [
      "slot",
      "blockId",
      "parentSlot",
      "parentBlockId",
      "fecRoots",
    ]);
    const child = block({ slot: item.slot, blockId: item.blockId });
    const parent = block({
      slot: item.parentSlot,
      blockId: item.parentBlockId,
    });
    const fecRoots = snapshotList(item.fecRoots, 1024, (value) => {
      check(++total <= 262144, "Too many ancestry FEC roots.");
      return address(value);
    });
    return {
      ...child,
      parentSlot: parent.slot,
      parentBlockId: parent.blockId,
      fecRoots,
    };
  });
  return { batch, ancestry: { descendant: block(descendant), links: path } };
}

export async function buildConsensusProof(input) {
  const options = fields(input, [
    "trust",
    "target",
    "wire",
    "epochs",
    "votes",
    "dataShreds",
    "block",
  ]);
  const { network, pins } = createFinalityEngine(options.trust);
  const trust = { ...network, epochDigests: pins };
  const target = block(options.target);
  const wire = copy(options.wire, 8192);
  const votes = copy(options.votes, 64 * 1024 * 1024);
  const { batch, ancestry } = metadata(options.block);
  const observer = createFinalityObserver(trust, options.epochs);
  const inclusion = createTransactionInclusion({
    target: { ...target, shredVersion: network.shredVersion },
    ...batch,
    wire,
    dataShreds: options.dataShreds,
  });
  // Consume the entire capture, even after the first sufficient quorum.
  for await (const frame of readFinalityFrames([votes])) observer.push(frame);
  const bundle = observer.exportBundle(ancestry.descendant ?? target);
  const proof = { bundle, inclusion, ...ancestry };
  const result = await verifyConsensusTransaction({
    trust,
    target,
    wire,
    proof,
  });
  if (ancestry.descendant) {
    // exportBundle retains just one direct proof per epoch. Recheck the
    // authenticated path against ALL observed direct certificates, including
    // any conflicting or skipped intermediate slot omitted by compaction.
    let index = 0;
    await observer.verifyAncestor(target, ancestry.descendant, (child) => {
      const row = ancestry.links[index++];
      check(
        row?.slot === child.slot && row.blockId === child.blockId,
        "Unexpected child.",
      );
      return { slot: row.parentSlot, blockId: row.parentBlockId };
    });
  }
  return { proof, result };
}
