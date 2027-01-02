// Read-only verification shared by the browser and CLI. A signature covers
// the message. Slots, fees, balances and local timings have separate sources.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import bs58 from "bs58";
import { edgenetReadRpc } from "../../src/capsules/devnet-rpc.js";
import { copyEvidence } from "../../src/capsules/public-envelope.js";
import {
  benchmarkByteLimit,
  decodeBenchmarkJson,
  executionRecord,
  ownField,
} from "../../src/capsules/readiness-archive.js";
import {
  parseReadinessRecord,
  verifyReadinessExecution,
} from "../../src/capsules/readiness-execution.js";
import { checkEdgenetCompute } from "../../src/capsules/readiness-inspect.js";
import {
  edgenetFee,
  edgenetGenesis,
  inspectEdgenetTransfer,
} from "../../src/capsules/edgenet.js";
import { createTransferMessage } from "../../src/capsules/transfer.js";
import { fields } from "../../src/capsules/wire.js";
import { summarizeBenchmark, validateBenchmark } from "./benchmark-stats.mjs";

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function verifyWire({
  scheme,
  wireBase64,
  sender,
  recipient,
  lamports,
  transactionId,
}) {
  const native = scheme === "mlDsa44";
  const size = native ? 3898 : 215;
  check(
    typeof wireBase64 === "string" &&
      wireBase64.length === 4 * Math.ceil(size / 3),
    "Unexpected transfer size.",
  );
  const raw = atob(wireBase64);
  check(
    raw.length === size && btoa(raw) === wireBase64,
    "Invalid transfer encoding.",
  );
  const wire = Uint8Array.from(raw, (c) => c.charCodeAt(0));
  if (native) {
    // Canonical typed payer, address context, signature, exact instruction,
    // compute settings and Edgenet's message-derived transaction ID.
    const signed = inspectEdgenetTransfer(wire);
    check(
      signed.sender === sender &&
        signed.recipient === recipient &&
        signed.lamports === String(lamports) &&
        signed.transactionId === transactionId,
      "Native transfer mismatch.",
    );
    return wire;
  }
  const signature = wire.subarray(1, 65);
  const message = wire.subarray(65);
  const expected = createTransferMessage({
    sender,
    recipient,
    lamports: String(lamports),
    recentBlockhash: bs58.encode(message.subarray(100, 132)),
    format: "legacy",
  });
  check(
    scheme === "ed25519" &&
      wire[0] === 1 &&
      bs58.encode(signature) === transactionId &&
      expected.every((byte, i) => byte === message[i]),
    "Legacy transfer mismatch.",
  );
  const key = bs58.decode(sender);
  for (const bytes of [key, signature.subarray(0, 32)]) {
    const point = ed25519.Point.fromBytes(bytes, false);
    check(
      !point.isSmallOrder() && point.isTorsionFree(),
      "Invalid Ed25519 point.",
    );
  }
  check(
    ed25519.verify(signature, message, key, { zip215: false }),
    "Invalid Ed25519 signature.",
  );
  return wire;
}

function balances(values, payer, recipient) {
  return (
    Array.isArray(values) &&
    values.length === 3 &&
    Object.is(values[0], payer) &&
    Object.is(values[1], recipient) &&
    values[2] === 1
  );
}
const empty = (value) => Array.isArray(value) && value.length === 0;
const optionalCount = (value) =>
  value == null ||
  (Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0));

function verifyRecord(input, expected) {
  const record = executionRecord(input, expected, false);
  check(
    expected.transactionIndex == null ||
      expected.transactionIndex === record.transactionIndex,
    "Invalid or conflicting transaction index.",
  );
  const {
    scheme,
    wire,
    wireBase64,
    slot,
    computeUnitsConsumed,
    payerBefore,
    recipientBefore,
    lamports,
  } = expected;
  check(
    record?.version === (scheme === "ed25519" ? "legacy" : 2) &&
      Number.isSafeInteger(slot) &&
      slot > 0 &&
      record.slot === slot &&
      Array.isArray(record.transaction) &&
      record.transaction.length === 2 &&
      record.transaction[0] === wireBase64 &&
      record.transaction[1] === "base64",
    "Recorded slot, version or signed bytes differ.",
  );
  const { meta } = record;
  check(
    meta?.err === null &&
      meta.status?.Ok === null &&
      Object.keys(meta.status).length === 1 &&
      meta.fee === edgenetFee &&
      (ownField(meta, "computeUnitsConsumed") ?? null) ===
        computeUnitsConsumed &&
      (computeUnitsConsumed === null ||
        (Number.isSafeInteger(computeUnitsConsumed) &&
          computeUnitsConsumed > 0)) &&
      balances(meta.preBalances, payerBefore, recipientBefore) &&
      balances(
        meta.postBalances,
        payerBefore - lamports - edgenetFee,
        recipientBefore + lamports,
      ),
    "Execution status, fee, compute units or running balances differ.",
  );
  // executionRecord validates the byte count. The native wire also limits it.
  if (scheme === "mlDsa44")
    checkEdgenetCompute(wire, computeUnitsConsumed, meta);
  check(
    empty(meta.loadedAddresses?.readonly) &&
      empty(meta.loadedAddresses?.writable) &&
      Object.keys(meta.loadedAddresses).length === 2 &&
      (meta.innerInstructions === null || empty(meta.innerInstructions)) &&
      empty(meta.preTokenBalances) &&
      empty(meta.postTokenBalances) &&
      empty(meta.rewards) &&
      meta.returnData == null,
    "Unexpected transaction effects.",
  );
  return meta.loadedAccountsDataSize ?? null;
}

function snapshot(transfer, wire, payerBefore, recipientBefore) {
  const {
    scheme,
    wireBase64,
    transactionId,
    slot,
    computeUnitsConsumed,
    lamports,
  } = transfer;
  const expected = {
    scheme,
    wire,
    wireBase64,
    transactionId,
    slot,
    transactionIndex: ownField(transfer.record, "transactionIndex"),
    computeUnitsConsumed,
    payerBefore,
    recipientBefore,
    lamports,
  };
  const loadedAccountsDataSize = verifyRecord(transfer.record, expected);
  return { ...expected, loadedAccountsDataSize };
}

// Verify a fresh pair of payers with equal starting balances. The funding
// signature authorizes only the split. The faucet ID is a reference.
function inspectRun(run) {
  const { senders, funding, pairs, lamports } = run;
  const { airdrop, faucetLamports, transferLamports, transactionId, record } =
    fields(funding, [
      "airdrop",
      "faucetLamports",
      "transferLamports",
      "transactionId",
      "record",
    ]);
  check(
    typeof airdrop === "string" &&
      airdrop.length <= 88 &&
      bs58.decodeUnsafe(airdrop)?.length === 64 &&
      airdrop !== "1".repeat(64) &&
      airdrop !== transactionId &&
      transferLamports === 1_000_000 + pairs * (lamports + edgenetFee) &&
      faucetLamports === 2 * transferLamports + edgenetFee,
    "Unexpected funding.",
  );
  const setup = {
    scheme: "ed25519",
    sender: senders.ed25519,
    recipient: senders.mlDsa44,
    lamports: transferLamports,
    transactionId,
    record,
    slot: record?.slot,
    computeUnitsConsumed:
      ownField(record?.meta, "computeUnitsConsumed") ?? null,
    wireBase64: record?.transaction?.[0],
  };
  const records = [snapshot(setup, verifyWire(setup), faucetLamports, 0)];
  const balance = { ed25519: transferLamports, mlDsa44: transferLamports };
  let received = 0;
  for (const attempt of run.attempts) {
    // The runner checkpoints the prepared wire, ID, sizes and local timings together.
    const prepared = [
      "transactionId",
      "wireBytes",
      "base64Bytes",
      "messageBytes",
      "signatureBytes",
      "signMs",
      "verifyMs",
    ];
    let wire;
    if (attempt.wireBase64 !== null) {
      check(
        prepared.every((key) => attempt[key] !== null),
        "Incomplete signed transfer.",
      );
      wire = verifyWire(attempt);
      check(
        attempt.transactionId !== transactionId &&
          attempt.transactionId !== airdrop,
        "Reused funding ID.",
      );
    } else {
      check(
        attempt.status === "failed" &&
          attempt.sentAt === null &&
          prepared.every((key) => attempt[key] === null),
        "Missing signed bytes.",
      );
    }
    if (attempt.status === "failed") {
      check(
        attempt.record === null &&
          attempt.slot === null &&
          attempt.feeLamports === null &&
          attempt.computeUnitsConsumed === null,
        "Unexpected settlement on a failed attempt.",
      );
      continue;
    }
    const { scheme, slot, feeLamports } = attempt;
    check(
      slot > records.at(-1).slot && feeLamports === edgenetFee,
      "Unexpected transfer order or fee.",
    );
    records.push(snapshot(attempt, wire, balance[scheme], received));
    balance[scheme] -= lamports + edgenetFee;
    received += lamports;
  }
  return records;
}

async function recheck(records, onProgress) {
  const read = (method, params) =>
    edgenetReadRpc(globalThis.fetch, method, params);
  check(
    (await read("getGenesisHash", [])) === edgenetGenesis,
    "Edgenet genesis mismatch.",
  );
  let checked = 0;
  for (const expected of records) {
    const current = await read("getTransaction", [
      expected.transactionId,
      {
        encoding: "base64",
        maxSupportedTransactionVersion: 2,
        commitment: "finalized",
      },
    ]);
    check(current !== null, "Finalized Edgenet transaction unavailable.");
    const observedBytes = verifyRecord(current, expected);
    // Either provider can omit the count. Zero is a reported measurement.
    check(
      expected.loadedAccountsDataSize === null ||
        observedBytes === null ||
        observedBytes === expected.loadedAccountsDataSize,
      "Reported loaded account data sizes differ.",
    );
    checked++;
    onProgress?.(checked, records.length);
  }
}

export function isBenchmarkDigest(value) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

export class BenchmarkDigestMismatch extends Error {
  constructor() {
    super("Benchmark archive SHA-256 mismatch.");
  }
}

function pinnedBytes(input, expectedSha256) {
  check(
    isBenchmarkDigest(expectedSha256),
    "Expected a lowercase SHA-256 digest.",
  );
  // Hash and parse the same bounded snapshot, including only the caller's
  // view when the input is a slice of a pooled buffer.
  let bytes;
  try {
    bytes = copyEvidence(input, benchmarkByteLimit);
  } catch {
    throw Error("Supply the original benchmark file bytes (up to 8 MiB).");
  }
  if (bytesToHex(sha256(bytes)) !== expectedSha256)
    throw new BenchmarkDigestMismatch();
  return bytes;
}

function inspectBenchmark(input) {
  const run = validateBenchmark(
    input instanceof Uint8Array
      ? decodeBenchmarkJson(input)
      : structuredClone(input),
  );
  const records = inspectRun(run);
  return { run, records, summary: summarizeBenchmark(run) };
}

export async function verifyBenchmark(input, options = {}) {
  // A misspelled or explicitly empty pin must not turn into an unpinned run.
  const names = ["rpc", "onProgress", "expectedSha256"].filter((name) =>
    Object.hasOwn(options, name),
  );
  const settings = fields(options, names);
  const rpc = ownField(settings, "rpc");
  const onProgress = ownField(settings, "onProgress");
  const pinned = Object.hasOwn(settings, "expectedSha256");
  check(
    (rpc === undefined || typeof rpc === "boolean") &&
      (onProgress === undefined || typeof onProgress === "function"),
    "Invalid verification options.",
  );
  if (pinned) input = pinnedBytes(input, settings.expectedSha256);
  const { run, records, summary } = inspectBenchmark(input);
  const verifiedTransfers = records.length - 1;
  const failedAttempts = run.attempts.length - verifiedTransfers;
  // Keep expected fields and verified wire copies private across awaits.
  if (rpc) await recheck(records, onProgress);
  return {
    ...(pinned ? { archiveSha256: settings.expectedSha256 } : {}),
    verification: rpc ? "finalized-rpc" : "offline-snapshot",
    network: "edgenet",
    genesisHash: edgenetGenesis,
    verifiedFundingTransfer: true,
    rpcFinalizedFundingTransfer: rpc === true,
    verifiedTransfers,
    rpcFinalizedTransfers: rpc ? verifiedTransfers : 0,
    failedAttempts,
    summary,
    limits: [
      rpc
        ? "Finality and execution rely on the pinned Edgenet RPC."
        : "Recorded slots and execution are snapshots. No live finality check was performed.",
      "Timings, failed attempts, faucet origin and completeness are runner reports.",
    ],
  };
}

export function isBenchmarkTransferId(value) {
  return (
    typeof value === "string" &&
    (/^[a-f0-9]{64}$/.test(value) ||
      /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value))
  );
}

// Preserve the selected record, including a reported index of zero. Reject
// extra fields rather than copying diagnostics or silently dropping claims.
function encodeTransferRecord(record) {
  const { meta } = fields(record, [
    "slot",
    "version",
    "transaction",
    "meta",
    ...["blockTime", "transactionIndex"].filter((key) =>
      Object.hasOwn(record, key),
    ),
  ]);
  fields(meta, [
    "err",
    "status",
    "fee",
    "innerInstructions",
    "loadedAddresses",
    "preBalances",
    "postBalances",
    "preTokenBalances",
    "postTokenBalances",
    "rewards",
    ...[
      "computeUnitsConsumed",
      "costUnits",
      "loadedAccountsDataSize",
      "logMessages",
      "returnData",
    ].filter((key) => Object.hasOwn(meta, key)),
  ]);
  fields(meta.status, ["Ok"]);
  fields(meta.loadedAddresses, ["readonly", "writable"]);
  const logs = ownField(meta, "logMessages");
  check(
    optionalCount(ownField(record, "blockTime")) &&
      optionalCount(ownField(meta, "costUnits")) &&
      optionalCount(ownField(meta, "loadedAccountsDataSize")) &&
      (logs == null || empty(logs)),
    "Unsupported benchmark record metadata.",
  );
  return new TextEncoder().encode(JSON.stringify(record));
}

// Offline only. The entire pinned run must verify, including the funding
// split and every other attempt, before any single record can leave it.
export function extractBenchmarkTransfer(input, options) {
  const { expectedSha256, expectedTransactionId } = fields(options, [
    "expectedSha256",
    "expectedTransactionId",
  ]);
  check(
    isBenchmarkTransferId(expectedTransactionId),
    "Invalid expected transaction ID.",
  );
  const { run } = inspectBenchmark(pinnedBytes(input, expectedSha256));
  // validateBenchmark enforces unique attempt IDs. Funding is separate.
  const row = run.attempts.find(
    (attempt) =>
      ownField(attempt, "transactionId") === expectedTransactionId &&
      ownField(attempt, "status") === "finalized",
  );
  check(
    row && Object.hasOwn(row, "record"),
    "No matching successful benchmark transfer.",
  );
  const recordBytes = encodeTransferRecord(row.record);
  const { wire, record } = parseReadinessRecord(recordBytes);
  const replay = verifyReadinessExecution(wire, record);
  check(
    replay.transactionId === expectedTransactionId &&
      replay.execution === "success" &&
      replay.verification === "system-transfers" &&
      replay.transfers.length === 1,
    "Benchmark transfer replay mismatch.",
  );
  return {
    verification: "offline-snapshot",
    network: "edgenet",
    archiveSha256: expectedSha256,
    recordSha256: bytesToHex(sha256(recordBytes)),
    wireSha256: bytesToHex(sha256(wire)),
    recordBytes,
    wire,
  };
}
