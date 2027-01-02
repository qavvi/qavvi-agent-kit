// A signed transaction authenticates instructions. It does not authenticate
// its slot, the starting ledger state, program execution or finality.
import bs58 from "bs58";
import { edgenetReadRpc } from "./devnet-rpc.js";
import { edgenetFee, edgenetGenesis } from "./edgenet.js";
import {
  inspectEdgenetSwapMessage,
  inspectEdgenetSwapSettlement,
} from "./edgenet-swap.js";
import {
  checkedTransactionIndex,
  checkLoadedAccountsDataSize,
  checkResult,
  cloneExecutionRecord,
  decodeRecordJson,
  denseArray,
  executionRecord,
  normalizeArchive,
  ownField,
} from "./readiness-archive.js";
import { checkSignedComputeLimit, inspectReadiness } from "./readiness-inspect.js";
import { address, amount, fields } from "./wire.js";

const system = "11111111111111111111111111111111";
const count = (n) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);
const empty = (a) => a == null || (Array.isArray(a) && a.length === 0);

function check(ok, reason = "Invalid transaction execution record.") {
  if (!ok) throw Error(reason);
}

// This decoder establishes only canonical transport encoding and byte bounds.
export function signedBytesFromRecord(record) {
  const tuple = ownField(record, "transaction");
  check(
    denseArray(tuple, 2) &&
      tuple[1] === "base64" &&
      typeof tuple[0] === "string" &&
      tuple[0].length <= 4 * Math.ceil(8192 / 3),
    "Expected one base64 getTransaction result.",
  );
  let text;
  try {
    text = atob(tuple[0]);
  } catch {
    throw Error("Invalid transaction encoding.");
  }
  check(
    text.length > 0 && text.length <= 8192 && btoa(text) === tuple[0],
    "Invalid transaction encoding.",
  );
  return Uint8Array.from(text, (c) => c.charCodeAt(0));
}

// Decode only. A self-contained record cannot establish what the caller signed.
export function parseReadinessRecord(bytes) {
  const record = decodeRecordJson(bytes);
  const wire = signedBytesFromRecord(record);
  checkLoadedAccountsDataSize(ownField(record, "meta"));
  // A JSON version label alone cannot select the v1 archive exception.
  checkedTransactionIndex(
    record,
    wire[0] === 0x81 && ownField(record, "version") === 1,
  );
  return { wire, record };
}

// CLI modes that keep only the wire must check labels before discarding them.
export function signedWireFromJson(bytes) {
  const { wire, record } = parseReadinessRecord(bytes);
  if (
    Object.hasOwn(record, "signature") ||
    Object.hasOwn(record, "transactionId")
  )
    checkResult(record, inspectReadiness(wire).transactionId);
  return wire;
}

function prepare(input) {
  check(
    input instanceof Uint8Array &&
      ArrayBuffer.isView(input) &&
      input.buffer instanceof ArrayBuffer &&
      input.length > 0 &&
      input.length <= 8192,
    "Expected a bounded signed Solana transaction.",
  );
  const wire = new Uint8Array(input);
  const tx = inspectReadiness(wire);
  check(
    tx.signaturesVerified === true,
    "Expected verified transaction signatures.",
  );
  return { wire, tx, encoded: btoa(String.fromCharCode(...wire)) };
}

// Loaded addresses are claims from the record. The wire commits to table
// indices, but does not provide the contents of the tables at this slot.
function accounts(tx, loaded) {
  const writable = new Set(tx.writableAccountIndices);
  const keys = [...tx.accountKeys];
  if (loaded != null || tx.unresolvedAccountCount) {
    const groups = fields(loaded, ["writable", "readonly"]);
    for (const group of ["writable", "readonly"]) {
      const expected = tx.lookups.reduce(
        (n, table) => n + table[group + "Indices"].length,
        0,
      );
      const values = groups[group];
      check(
        denseArray(values, expected),
        "Lookup count mismatch.",
      );
      for (const key of values) {
        check(
          typeof key === "string" &&
            key.length <= 44 &&
            bs58.decodeUnsafe(key)?.length === 32,
          "Invalid lookup address.",
        );
        if (group === "writable") writable.add(keys.length);
        keys.push(key);
      }
    }
  }
  check(new Set(keys).size === keys.length, "Duplicate account address.");
  return { keys, writable };
}

function executionStatus(meta) {
  const { err, status } = meta;
  if (err !== null) {
    // Recognize the RPC error enum without surfacing untrusted error text.
    const tag =
      typeof err === "string"
        ? err
        : err &&
            !Array.isArray(err) &&
            typeof err === "object" &&
            Object.keys(err).length === 1
          ? Object.keys(err)[0]
          : null;
    check(
      typeof tag === "string" && /^[A-Za-z][A-Za-z0-9]{0,79}$/.test(tag),
      "Invalid execution error.",
    );
  }
  if (Object.hasOwn(meta, "status")) {
    const key = err === null ? "Ok" : "Err";
    const value = fields(status, [key])[key];
    check(
      JSON.stringify(value) === JSON.stringify(err),
      "Conflicting execution status.",
    );
  }
  return err === null ? "success" : "failed";
}

function balances(values, length) {
  check(
    denseArray(values, length),
    "Wrong balance count.",
  );
  return Array.from(values, (n) => {
    // JSON numbers above MAX_SAFE_INTEGER may have been rounded before this call.
    check(count(n), "Expected exact nonnegative safe integer balances.");
    return BigInt(n);
  });
}

function ledger(tx, meta, execution) {
  const { keys, writable } = accounts(tx, meta.loadedAddresses);
  const pre = balances(meta.preBalances, keys.length);
  const post = balances(meta.postBalances, keys.length);
  const fee = BigInt(meta.fee);
  check(pre[0] >= fee, "Fee exceeds payer balance.");
  let net = 0n;
  const deltas = keys.map((address, accountIndex) => {
    const before = pre[accountIndex];
    const after = post[accountIndex];
    const delta = after - before;
    check(
      writable.has(accountIndex) || delta === 0n,
      "Read-only balance changed.",
    );
    if (execution === "failed") {
      check(
        delta === (accountIndex === 0 ? -fee : 0n),
        "Failed transaction reports changes beyond its fee.",
      );
    }
    net += delta;
    return Object.freeze({
      accountIndex,
      address,
      preLamports: String(before),
      postLamports: String(after),
      deltaLamports: String(delta),
    });
  });
  check(net === -fee, "Lamport deltas do not reconcile with the reported fee.");
  return { pre, post, fee, writable, deltas: Object.freeze(deltas) };
}

function systemAmount(instruction) {
  if (
    instruction.programId !== system ||
    instruction.accountIndices.length !== 2
  )
    return null;
  const data = Uint8Array.from(atob(instruction.dataBase64), (c) =>
    c.charCodeAt(0),
  );
  const view = new DataView(data.buffer);
  if (data.length !== 12 || view.getUint32(0, true) !== 2) return null;
  return view.getBigUint64(4, true);
}

// Snapshot the same independent order at MCP startup and in the SDK.
export function transferPin(policy) {
  if (!("expectedSolTransfer" in policy)) return undefined;
  const pin = Object.getOwnPropertyDescriptor(policy, "expectedSolTransfer");
  const terms = fields(pin?.value, ["sender", "recipient", "lamports"]);
  address(terms.sender);
  address(terms.recipient);
  amount(terms.lamports);
  if (terms.sender === terms.recipient)
    throw Error("Expected distinct SOL transfer accounts.");
  return terms;
}

// Internal to readiness. Only inspectReadiness supplies this layout. The
// signer at index 0 pays the fee and may sponsor a different signed sender.
// No account lookup, embedded payment leg or unsigned RPC label can fill it.
export function matchesSolTransfer(tx, expected) {
  const signers = tx.signers.length;
  if (
    (signers !== 1 && signers !== 2) ||
    tx.lookupCount ||
    tx.unresolvedAccountCount ||
    tx.accountKeys.length !== signers + 2 ||
    tx.instructions.length !== 1
  )
    return false;
  const [ix] = tx.instructions;
  const sender = signers - 1;
  const recipient = signers;
  const program = signers + 1;
  return (
    ix.programIndex === program &&
    ix.accountIndices[0] === sender &&
    ix.accountIndices[1] === recipient &&
    tx.writableAccountIndices.includes(0) &&
    tx.writableAccountIndices.includes(sender) &&
    tx.writableAccountIndices.includes(recipient) &&
    !tx.writableAccountIndices.includes(program) &&
    tx.accountKeys[sender] === expected.sender &&
    tx.accountKeys[recipient] === expected.recipient &&
    systemAmount(ix) === BigInt(expected.lamports)
  );
}

// Only the matched System instruction binds its source account to a
// verified signer. A separate fee payer occupies the first signer slot.
export function matchedSolSenderScheme(tx, expected) {
  if (!matchesSolTransfer(tx, expected)) return;
  const [source] = tx.instructions[0].accountIndices;
  return tx.signers[source].scheme;
}

function replayTransfers(tx, amounts, state, meta) {
  check(
    empty(meta.innerInstructions) &&
      empty(meta.preTokenBalances) &&
      empty(meta.postTokenBalances) &&
      meta.returnData == null,
    "Unexpected metadata for System transfers.",
  );
  const { pre, post, writable, fee } = state;
  const base = BigInt(edgenetFee * tx.signers.length);
  check(
    fee === base + BigInt(tx.config?.priorityFeeLamports ?? 0),
    "Unexpected transfer fee for the Edgenet profile.",
  );
  const expected = pre.slice();
  expected[0] -= fee;
  const transfers = tx.instructions.map((ix, i) => {
    const [from, to] = ix.accountIndices;
    const lamports = amounts[i];
    check(
      from < tx.signers.length &&
        writable.has(from) &&
        writable.has(to) &&
        ix.programIndex !== from &&
        ix.programIndex !== to,
      "Invalid System transfer authority or permissions.",
    );
    // Debit and credit in signed order. Matching only aggregate deltas
    // would miss spending funds received by a later instruction.
    check(
      expected[from] >= lamports,
      "Insufficient balance at transfer instruction.",
    );
    expected[from] -= lamports;
    expected[to] += lamports;
    check(
      expected[to] <= 0xffff_ffff_ffff_ffffn,
      "Transfer credit exceeds u64.",
    );
    return Object.freeze({
      sender: tx.accountKeys[from],
      recipient: tx.accountKeys[to],
      lamports: String(lamports),
    });
  });
  check(
    expected.every((value, i) => value === post[i]),
    "System transfer balance mismatch.",
  );
  return { verification: "system-transfers", transfers, tokenTransfer: null };
}

// Identify the kit's fixed bilateral System Transfer + SPL TransferChecked
// profile from signed bytes alone. Once matched, a bad record must fail.
function swapTerms(wire, tx) {
  if (
    tx.version !== 2 ||
    wire.length !== 7778 ||
    tx.accountKeys.length !== 7 ||
    tx.signers.length !== 2 ||
    tx.instructions.length !== 2
  )
    return null;
  const view = new DataView(wire.buffer);
  const terms = {
    buyer: tx.accountKeys[0],
    seller: tx.accountKeys[1],
    mint: tx.accountKeys[4],
    blockhash: bs58.encode(wire.subarray(8, 40)),
    lamports: String(view.getBigUint64(288, true)),
    tokenAmount: String(view.getBigUint64(301, true)),
    decimals: wire[309],
  };
  try {
    inspectEdgenetSwapMessage(wire.subarray(0, 310), terms);
    return terms;
  } catch {
    return null;
  }
}

function replay({ tx, wire }, record, state, execution) {
  const reported = {
    verification: "reported-only",
    transfers: [],
    tokenTransfer: null,
  };
  if (execution === "failed" || tx.unresolvedAccountCount) return reported;
  const amounts = tx.instructions.map(systemAmount);
  if (amounts.length && amounts.every((value) => value !== null))
    return replayTransfers(tx, amounts, state, record.meta);
  const terms = swapTerms(wire, tx);
  if (!terms) return reported;
  const swap = inspectEdgenetSwapSettlement(record, {
    wire,
    terms,
    transactionId: tx.transactionId,
  });
  check(record.meta.returnData == null, "Unexpected swap return data.");
  return {
    verification: "edgenet-swap",
    transfers: [
      Object.freeze({
        sender: swap.buyer,
        recipient: swap.seller,
        lamports: swap.lamports,
      }),
    ],
    tokenTransfer: Object.freeze({
      source: swap.source,
      destination: swap.destination,
      mint: swap.mint,
      amount: swap.tokenAmount,
      decimals: swap.decimals,
    }),
  };
}

function inspect(signed, input, source) {
  const { tx, encoded } = signed;
  // Bind the private snapshot to the signed wire before applying its limits.
  const transaction = ownField(input, "transaction");
  check(
    ownField(input, "version") === tx.version &&
      denseArray(transaction, 2) &&
      transaction[1] === "base64" &&
      transaction[0] === encoded,
    "Version or signed bytes mismatch.",
  );
  const record = source === "snapshot" && tx.version === 1
    ? normalizeArchive(input, tx)
    : executionRecord(input, tx);
  check(count(record.slot) && record.slot > 0, "Slot mismatch.");
  const { meta } = record;
  check(
    count(meta.fee) &&
      (meta.computeUnitsConsumed == null || count(meta.computeUnitsConsumed)) &&
      empty(meta.rewards),
    "Unexpected fee, compute units or rewards.",
  );
  const execution = executionStatus(meta);
  if (execution === "success")
    checkSignedComputeLimit(tx.config, meta.computeUnitsConsumed);
  const state = ledger(tx, meta, execution);
  const checked = replay(signed, record, state, execution);
  const balanceReplayVerified = checked.verification !== "reported-only";
  const limits = [
    source === "snapshot"
      ? "The supplied snapshot cannot establish the cluster, execution or finality."
      : "Finality and execution rely on the pinned Edgenet RPC.",
    balanceReplayVerified
      ? "Only balance changes are recomputed from signed instructions and reported starting balances. No validator replay."
      : "The execution outcome is reported. Program behavior was not replayed.",
  ];
  if (tx.unresolvedAccountCount)
    limits.push(
      "Lookup addresses come from the record. Historical table contents were not authenticated.",
    );
  return Object.freeze({
    transactionId: tx.transactionId,
    slot: record.slot,
    feeLamports: meta.fee,
    computeUnitsConsumed: meta.computeUnitsConsumed ?? null,
    execution,
    source,
    rpcFinalized: source === "edgenet",
    verification: checked.verification,
    balanceReplayVerified,
    accountDeltas: state.deltas,
    transfers: Object.freeze(checked.transfers),
    tokenTransfer: checked.tokenTransfer,
    limits: Object.freeze(limits),
  });
}

function inspectSnapshot(signed, record) {
  return inspect(signed, cloneExecutionRecord(record), "snapshot");
}

export function verifyReadinessExecution(wire, record) {
  return inspectSnapshot(prepare(wire), record);
}

// Bind the approved order to the same private wire copy used for replay.
// Keep only an immutable ceiling across record access or an RPC await.
function feeCeiling(tx, policy) {
  const pins = fields(policy, [
    "expectedFeePayer", "expectedSolTransfer", "maxFeeLamports",
  ]);
  check(
    tx.feePayer === address(pins.expectedFeePayer) &&
      matchesSolTransfer(tx, transferPin(pins)),
    "Signed transaction does not match the approved SOL order or fee payer.",
  );
  return amount(pins.maxFeeLamports);
}

function checkBudget(report, ceiling) {
  check(
    report.execution === "success" &&
      report.verification === "system-transfers" &&
      report.balanceReplayVerified &&
      report.transfers.length === 1,
    "Expected a successful direct SOL transfer with balance replay.",
  );
  check(
    BigInt(report.feeLamports) <= ceiling,
    "Reported fee exceeds the fee ceiling.",
  );
  // Account zero pays the fee. When it also sends the SOL, both role
  // debits refer to the same balance change and must never be added.
  const [payer, second] = report.accountDeltas;
  const sponsored = report.transfers[0].sender !== payer.address;
  const debit = (entry) => String(-BigInt(entry.deltaLamports));
  return Object.freeze({
    ...report,
    transferBudget: Object.freeze({
      sponsored,
      feePayerDebitLamports: debit(payer),
      senderDebitLamports: debit(sponsored ? second : payer),
      feeWithinLimit: true,
    }),
  });
}

export function verifyReadinessTransferBudget(wire, record, policy) {
  const signed = prepare(wire);
  const ceiling = feeCeiling(signed.tx, policy);
  return checkBudget(inspectSnapshot(signed, record), ceiling);
}

function transferPosition(record, report) {
  // Keep the paired format numeric, as in the Readiness Action. A single
  // archive replay can also normalize decimal strings in a v1 snapshot.
  const index = Object.hasOwn(record, "transactionIndex") ? record.transactionIndex : null;
  const { meta } = record;
  const units = Object.hasOwn(meta, "computeUnitsConsumed") ? meta.computeUnitsConsumed : null;
  check(
    report.execution === "success" && report.verification === "system-transfers" &&
      report.balanceReplayVerified && report.transfers.length === 1 &&
      (index === null || count(index)) && record.slot === report.slot &&
      meta.fee === report.feeLamports && units === report.computeUnitsConsumed &&
      meta.preBalances.every(count) && meta.postBalances.every(count),
    "Expected numeric observations of one successful SOL transfer.",
  );
  return index;
}

// Internal to the SDK and agent reader. Both replays must use the same
// independently pinned signed bytes. A v2 ID alone only identifies a message.
export function matchTransferObservations(record, replay, reference, observed) {
  const index = transferPosition(record, replay);
  check(
    transferPosition(reference, observed) === index &&
      replay.slot === observed.slot && replay.feeLamports === observed.feeLamports &&
      replay.computeUnitsConsumed === observed.computeUnitsConsumed &&
      checkLoadedAccountsDataSize(record.meta) === checkLoadedAccountsDataSize(reference.meta) &&
      replay.accountDeltas.length === observed.accountDeltas.length &&
      replay.accountDeltas.every((account, i) => {
        const other = observed.accountDeltas[i];
        return account.address === other.address && account.preLamports === other.preLamports &&
          account.postLamports === other.postLamports;
      }),
    "SOL transfer observations disagree.",
  );
  return index;
}

export function verifyReadinessTransferPair(wire, record, reference, policy) {
  const signed = prepare(wire);
  const ceiling = feeCeiling(signed.tx, policy);
  const first = cloneExecutionRecord(record);
  const replay = checkBudget(inspect(signed, first, "snapshot"), ceiling);
  const second = cloneExecutionRecord(reference);
  const observed = inspect(signed, second, "snapshot");
  const transactionIndex = matchTransferObservations(first, replay, second, observed);
  return Object.freeze({
    ...replay,
    transactionIndex,
    solReferenceMatched: true,
    independentSourcesVerified: false,
  });
}

function active(signal) {
  if (signal?.aborted)
    throw new DOMException("Edgenet lookup canceled.", "AbortError");
}

function readOptions(options, allowBudget = false) {
  const names = Object.hasOwn(options, "signal") ? ["signal"] : [];
  if (allowBudget && "transferBudget" in options) names.push("transferBudget");
  const captured = fields(options, names);
  const { signal } = captured;
  check(
    signal === undefined || signal instanceof AbortSignal,
    "Invalid abort signal.",
  );
  active(signal);
  return captured;
}

async function finalized(transactionId, signal) {
  const fetcher = (url, init) =>
    globalThis.fetch(url, {
      ...init,
      signal: signal ? AbortSignal.any([init.signal, signal]) : init.signal,
    });
  const read = async (method, params) => {
    active(signal);
    try {
      const result = await edgenetReadRpc(fetcher, method, params);
      active(signal);
      return result;
    } catch {
      active(signal);
      throw Error("Could not read the pinned Edgenet RPC.");
    }
  };
  check(
    (await read("getGenesisHash", [])) === edgenetGenesis,
    "Wrong Edgenet genesis hash.",
  );
  const record = await read("getTransaction", [
    transactionId,
    {
      encoding: "base64",
      maxSupportedTransactionVersion: 2,
      commitment: "finalized",
    },
  ]);
  active(signal);
  if (record === null)
    throw Object.assign(Error("No finalized Edgenet transaction found."), {
      code: "QAVVI_NOT_FINALIZED",
    });
  return record;
}

function prepareEdgenet(wire) {
  const signed = prepare(wire);
  check(
    signed.tx.version !== 1,
    "Use a local record for v1. Edgenet lookup is unavailable.",
  );
  return signed;
}

export async function fetchReadinessExecution(wire, options = {}) {
  const pins = readOptions(options, true);
  const signed = prepareEdgenet(wire);
  const ceiling = Object.hasOwn(pins, "transferBudget")
    ? feeCeiling(signed.tx, pins.transferBudget)
    : undefined;
  const record = await finalized(signed.tx.transactionId, pins.signal);
  const report = inspect(signed, record, "edgenet");
  return {
    report: ceiling === undefined ? report : checkBudget(report, ceiling),
    record,
  };
}

// ID-based discovery authenticates the returned message and signers. Only
// the byte-based API can compare the wire with a caller's independent copy.
export async function lookupEdgenetExecution(transactionId, options = {}) {
  const { signal } = readOptions(options);
  check(
    typeof transactionId === "string" &&
      transactionId.length <= 88 &&
      (/^[0-9a-f]{64}$/.test(transactionId) ||
        bs58.decodeUnsafe(transactionId)?.length === 64),
    "Expected a canonical Edgenet transaction ID.",
  );
  const record = await finalized(transactionId, signal);
  const signed = prepareEdgenet(signedBytesFromRecord(record));
  check(
    signed.tx.transactionId === transactionId,
    "Edgenet transaction ID mismatch.",
  );
  return {
    wire: signed.wire,
    report: inspect(signed, record, "edgenet"),
    record,
  };
}
