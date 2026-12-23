// Offline only. The signed wire authenticates the transaction, never its RPC metadata.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { edgenetFee } from "./edgenet.js";
import { fields } from "./wire.js";
import { inspectReadiness } from "./readiness-inspect.js";
import {
  signedBytesFromRecord,
  verifyReadinessExecution,
} from "./readiness-execution.js";
import {
  inspectVectorAuthorization,
  inspectVectorCompute,
  verifyVectorAuthorization,
  verifyVectorSwap,
} from "./vector.js";

function check(ok, message = "Invalid post-quantum execution record.") {
  if (!ok) throw Error(message);
}

// Archived RPC responses preserve u64 fields as decimal strings. Never round
// a value to fit the execution checker's safe integer representation.
function exact(n) {
  if (typeof n === "string" && /^(0|[1-9][0-9]{0,15})$/.test(n)) n = Number(n);
  check(Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0));
  return n;
}

function normalize(record, tx) {
  const { meta } = record;
  check(!Object.hasOwn(record, "error") && meta?.err === null);
  if (Object.hasOwn(record, "signature"))
    check(record.signature === tx.transactionId);
  record.slot = exact(record.slot);
  meta.computeUnitsConsumed = exact(meta.computeUnitsConsumed);
  meta.fee = exact(meta.fee);
  for (const key of ["preBalances", "postBalances"]) {
    check(
      Array.isArray(meta[key]) && meta[key].length === tx.accountKeys.length,
    );
    meta[key] = meta[key].map(exact);
  }
  const { mask, computeUnitLimit, priorityFeeLamports } = tx.config;
  check(
    mask & 4 &&
      computeUnitLimit <= 1_400_000 &&
      meta.computeUnitsConsumed > 0 &&
      meta.computeUnitsConsumed <= computeUnitLimit,
    "Missing or inconsistent signed compute budget.",
  );
  // The challenge Vector deployment uses one Ed25519 payer. Native v2
  // charges per signer. Both encode the priority fee in total lamports.
  const base = tx.version === 1 ? 5000 : tx.signers.length * edgenetFee;
  check(
    BigInt(meta.fee) === BigInt(base) + BigInt(priorityFeeLamports),
    "Unexpected fee for the signed transaction.",
  );
}

// Use a structural key for comparisons, never for authorization. Static key
// indices can move when an address changes. Keep account roles and aliasing,
// not addresses, blockhashes, signature bytes or transfer amounts.
function operation({ programId, dataBase64 }) {
  const data = atob(dataBase64);
  // System uses u32 tags, SPL and Vector use u8 tags. Include up to an
  // Anchor discriminator for other programs. Equal layouts may branch on state.
  const width =
    programId === "11111111111111111111111111111111"
      ? 4
      : [
            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
            "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb",
            "DbtwJUKgyCDmYds6k1137Pq28hX9g12LtfCWLkDHAzib",
          ].includes(programId)
        ? 1
        : 8;
  return [programId, data.length, btoa(data.slice(0, width))];
}

function workload(tx, stages, wrapped) {
  const seen = new Map();
  const writable = new Set(tx.writableAccountIndices);
  function role(index) {
    if (!seen.has(index)) seen.set(index, seen.size);
    return [
      seen.get(index),
      writable.has(index),
      index < tx.signers.length ? index : null,
    ];
  }
  const shape = [
    "qavvi.solana.workload.v1",
    tx.version,
    tx.signers.map((s) => [s.scheme, s.writable]),
    tx.accountKeys.length,
    writable.size,
    tx.config.heapBytes,
    tx.instructions.map((ix, i) => {
      const stage = stages?.[i];
      return [
        stage && stage.stage !== "setup"
          ? [ix.programId, ix.dataBytes, stage.stage, stage.scheme]
          : operation(ix),
        ix.accountIndices.map(role),
      ];
    }),
    wrapped.map((ix) => [operation(ix), ix.accounts.length]),
  ];
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(shape))));
}

export function auditQuantumTransaction(input, options = {}) {
  const opts = fields(
    options,
    ["expectedWire", "priorState", "swapPolicy"].filter((k) =>
      Object.hasOwn(options, k),
    ),
  );
  const pinned = Object.hasOwn(opts, "expectedWire");
  const prior = Object.hasOwn(opts, "priorState");
  const policy = Object.hasOwn(opts, "swapPolicy");
  check(!policy || prior, "Supply trusted prior state with a swap policy.");

  const record = structuredClone(input);
  const wire = signedBytesFromRecord(record);
  if (pinned) {
    const expected = opts.expectedWire;
    check(
      expected instanceof Uint8Array &&
        ArrayBuffer.isView(expected) &&
        expected.buffer instanceof ArrayBuffer &&
        expected.length === wire.length &&
        wire.every((byte, i) => byte === expected[i]),
      "Record does not match the supplied wire.",
    );
  }
  const tx = inspectReadiness(wire);
  check(
    tx.signaturesVerified === true && tx.instructions.length > 0,
    "Expected signed instructions.",
  );
  const vector = tx.version === 1;
  check(
    vector || (tx.version === 2 && tx.mlDsa44 > 0),
    "Expected Vector v1 or a native ML-DSA-44 transaction.",
  );
  check(
    vector || (!prior && !policy),
    "Vector policy supplied for a native transaction.",
  );

  normalize(record, tx);
  const execution = verifyReadinessExecution(wire, record);
  check(execution.execution === "success");
  const profile = vector ? inspectVectorCompute(record) : null;
  let authorization;
  if (vector) {
    if (policy)
      authorization = verifyVectorSwap(wire, opts.priorState, opts.swapPolicy);
    else if (prior)
      authorization = verifyVectorAuthorization(wire, opts.priorState);
    else authorization = inspectVectorAuthorization(wire);
  }
  // An authenticated v1 envelope only verifies the payer. Never use that
  // fact as a fallback for an absent member signature or instruction check.
  const signaturesChecked = vector
    ? authorization.signaturesChecked === true
    : tx.signaturesVerified;
  const instructionsBound = vector
    ? authorization.instructionsBound === true
    : tx.signaturesVerified;
  if (prior)
    check(
      signaturesChecked && instructionsBound,
      "Unverified Vector authorization.",
    );
  const stages = profile?.stages ?? null;
  const units = execution.computeUnitsConsumed;
  const limit = tx.config.computeUnitLimit;

  return {
    kind: vector ? "vector" : "native",
    transactionId: tx.transactionId,
    slot: execution.slot,
    wireBytes: tx.wireBytes,
    units,
    limit,
    remaining: limit - units,
    verificationUnits: profile?.verificationUnits ?? null,
    stages,
    schemes: (authorization?.members ?? tx.signers).map((m) => m.scheme),
    feePayerScheme: tx.feePayerScheme,
    feeLamports: String(execution.feeLamports),
    envelopeVerified: true,
    wireMatched: pinned,
    signaturesChecked,
    instructionsBound,
    authorizationVerified: signaturesChecked && instructionsBound,
    swapPolicyMatched: policy,
    balanceReplayVerified: execution.balanceReplayVerified,
    executionSource: "rpc",
    executionVerified: false,
    finalityVerified: false,
    workload: workload(tx, stages, authorization?.instructions ?? []),
  };
}
