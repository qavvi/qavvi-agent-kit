// Composition boundary. The slot, block ID, signed bytes, policy and replay
// authority come from the application, separately from the supplied evidence.
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { fields } from "./wire.js";
import {
  block,
  binary,
  createFinalityEngine,
  verifyFinalityBundle,
} from "./finality-core.js";
import { verifyFinalityAncestry } from "./finality-ancestry.js";
import { fetchVerifiedFinality } from "./finality-client.js";
import { verifyTransactionInclusion } from "./finality-inclusion.js";
import {
  snapshotIntent,
  verifyReplaySettlement,
} from "./finality-settlement.js";

const format = "qavvi.sol-replay.v1";
const context = new TextEncoder().encode("QAVVI_SOL_REPLAY_V1");
const encode = (bytes) => btoa(String.fromCharCode(...bytes));
const coordinates = [
  "genesisHash",
  "slot",
  "blockId",
  "firstShredIndex",
  "entryIndex",
  "transactionIndex",
];
function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function copyBytes(value, limit) {
  check(
    value instanceof Uint8Array &&
      ArrayBuffer.isView(value) &&
      value.buffer instanceof ArrayBuffer &&
      value.byteLength > 0 &&
      value.byteLength <= limit,
    "Expected bounded, private transaction or verifier bytes.",
  );
  const owned = new Uint8Array(value);
  check(owned.length > 0 && owned.length <= limit, "Invalid byte length.");
  return owned;
}
function publicKey(value) {
  const key = copyBytes(value, 1312);
  check(
    key.length === 1312 && key.some(Boolean),
    "Expected an independently pinned ML-DSA-44 replay key.",
  );
  return key;
}

// Verify inclusion before any asynchronous boundary. Both paths run the same
// full block verifier. A previously returned status is never a proof input.
async function verifyBlockAndEntry(options, wire) {
  const { network, pins } = createFinalityEngine(options.trust);
  const trust = { ...network, epochDigests: pins };
  const target = block(options.target);
  const { inclusion, bundle, service, descendant, links } = options;
  const ancestry = descendant !== undefined || links !== undefined;
  check(
    !ancestry ||
      (descendant !== undefined &&
        links !== undefined &&
        service === undefined),
    "Ancestor verification requires the direct bundle and a complete parent path.",
  );
  check(
    (bundle !== undefined) !== (service !== undefined),
    "Choose exactly one finality proof source.",
  );
  const included = verifyTransactionInclusion(
    inclusion,
    { ...target, shredVersion: network.shredVersion },
    wire,
  );
  const finality = ancestry
    ? await verifyFinalityAncestry({ trust, target, descendant, bundle, links })
    : service === undefined
      ? verifyFinalityBundle(bundle, trust, target)
      : await fetchVerifiedFinality({ ...service, trust, target });
  const { firstShredIndex, entryIndex, transactionIndex, transactionDigest } =
    included;
  const location = Object.freeze({
    genesisHash: network.genesisHash,
    ...target,
    firstShredIndex,
    entryIndex,
    transactionIndex,
  });
  return Object.freeze({
    ...finality,
    scope: "transaction-inclusion",
    location,
    transactionDigest,
    networkActivationVerified: false,
    transactionInclusionVerified: true,
    executionCommittedByBlock: false,
    executionVerified: false,
    settlementVerified: false,
  });
}

export async function verifyFinalizedTransaction(options) {
  return verifyBlockAndEntry(options, copyBytes(options.wire, 8192));
}

// Canonical, versioned Qavvi operator statement. Solana consensus signatures
// cover the block ID only. A different key vouches for the execution values.
function report(input) {
  const record = fields(input, [
    ...coordinates,
    "wire",
    "err",
    "retained",
    "feeLamports",
    "preBalances",
    "postBalances",
  ]);
  const balances = (input) => {
    check(
      Array.isArray(input) &&
        input.length === 3 &&
        Reflect.ownKeys(input).length === 4,
      "Invalid balance list.",
    );
    return Object.freeze(
      [0, 1, 2].map((i) => {
        const d = Object.getOwnPropertyDescriptor(input, i);
        check(
          d?.enumerable && typeof d.value === "string" && d.value.length <= 20,
          "Invalid balance value.",
        );
        return d.value;
      }),
    );
  };
  return Object.freeze({
    ...record,
    wire: copyBytes(record.wire, 8192),
    preBalances: balances(record.preBalances),
    postBalances: balances(record.postBalances),
  });
}
function portable(execution) {
  return Object.freeze({ ...execution, wire: encode(execution.wire) });
}
function payload(execution) {
  // Only validated primitive fields in a fixed order enter the signing input.
  return new TextEncoder().encode(
    JSON.stringify([
      format,
      ...coordinates.map((k) => execution[k]),
      encode(execution.wire),
      execution.err,
      execution.retained,
      execution.feeLamports,
      execution.preBalances,
      execution.postBalances,
    ]),
  );
}
function verifySignature(key, execution, signature) {
  check(
    ml_dsa44.verify(signature, payload(execution), key, { context }),
    "Replay receipt signature does not match the pinned operator.",
  );
}
function summary(included, transfer, key) {
  return Object.freeze({
    ...included,
    scope: "sol-transfer",
    executionVerified: true,
    settlementVerified: true,
    executionSource: key ? "pinned-replay-receipt" : "trusted-local-replay",
    replayKeySha256: key ? bytesToHex(sha256(key)) : null,
    transfer,
  });
}
function replayCallback(options) {
  check(
    typeof options.replay === "function" && options.receipt === undefined,
    "Supply only a trusted validator replay callback.",
  );
  return options.replay;
}
async function local(options, replay) {
  const intent = snapshotIntent(options.intent);
  const wire = copyBytes(options.wire, 8192);
  const included = await verifyBlockAndEntry(options, wire);
  // Give the adapter a locator, never expected balances or bytes to echo back.
  const execution = report(await replay(included.location));
  const transfer = verifyReplaySettlement({
    ...included.location,
    wire,
    intent,
    execution,
  });
  return { included, transfer, execution };
}

export async function verifyFinalizedTransfer(options) {
  if (options.replay !== undefined) {
    check(
      options.replayPublicKey === undefined,
      "Choose exactly one execution source.",
    );
    const { included, transfer } = await local(
      options,
      replayCallback(options),
    );
    return summary(included, transfer);
  }
  const intent = snapshotIntent(options.intent);
  const wire = copyBytes(options.wire, 8192);
  const key = publicKey(options.replayPublicKey);
  const receipt = fields(options.receipt, ["format", "execution", "signature"]);
  check(receipt.format === format, "Unsupported replay receipt.");
  const data = fields(receipt.execution, [
    ...coordinates,
    "wire",
    "err",
    "retained",
    "feeLamports",
    "preBalances",
    "postBalances",
  ]);
  data.wire = binary(data.wire, [wire.length]);
  const execution = report(data);
  const signature = binary(receipt.signature, [2420]);
  const included = await verifyBlockAndEntry(options, wire);
  const transfer = verifyReplaySettlement({
    ...included.location,
    wire,
    intent,
    execution,
  });
  verifySignature(key, execution, signature);
  return summary(included, transfer, key);
}

export async function issueFinalityReceipt(options) {
  const { sign } = options;
  check(typeof sign === "function", "Expected an ML-DSA-44 signing callback.");
  const key = publicKey(options.replayPublicKey);
  const { execution } = await local(options, replayCallback(options));
  const signature = copyBytes(
    await sign(payload(execution), context.slice()),
    2420,
  );
  check(signature.length === 2420, "Expected an ML-DSA-44 signature.");
  verifySignature(key, execution, signature);
  return Object.freeze({
    format,
    execution: portable(execution),
    signature: encode(signature),
  });
}

// Trusted checkout and operator pins are deliberately separate from the archive.
export async function verifySettlementArchive({ trust, expected, proof }) {
  const { target, wire, intent, replayPublicKey } = fields(expected, [
    "target",
    "wire",
    "intent",
    "replayPublicKey",
  ]);
  const { bundle, inclusion, receipt, descendant, links } = fields(
    proof,
    Object.hasOwn(proof, "descendant")
      ? ["bundle", "inclusion", "receipt", "descendant", "links"]
      : ["bundle", "inclusion", "receipt"],
  );
  if (Object.hasOwn(proof, "descendant"))
    check(descendant && links, "Incomplete parent path.");
  return verifyFinalizedTransfer({
    trust,
    target,
    wire: binary(wire, [215, 217, 3898]),
    intent,
    replayPublicKey: binary(replayPublicKey, [1312]),
    bundle,
    inclusion,
    receipt,
    descendant,
    links,
  });
}
