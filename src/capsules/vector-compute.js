import { denseArray, executionRecord, ownField } from "./readiness-archive.js";

// Solana reports inclusive CU at each call depth. Only top-level calls
// correspond to signed instructions. Children are already in their parent.
const invocation =
  /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[([1-9]\d?)\]$/;
const consumed =
  /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) consumed ([1-9]\d{0,6}) of ([1-9]\d{0,6}) compute units$/;
const success = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) success$/;
const system = "11111111111111111111111111111111";

function check(value) {
  if (!value) throw Error("Missing or inconsistent Vector compute evidence.");
}

function positive(value) {
  if (typeof value === "string" && /^[1-9][0-9]{0,15}$/.test(value))
    value = Number(value);
  check(Number.isSafeInteger(value) && value > 0);
  return value;
}

function costs(logs, instructions, limit, units) {
  check(
    Array.isArray(logs) &&
      logs.length > 0 &&
      logs.length <= 2048 &&
      denseArray(logs, logs.length),
  );
  const stack = [];
  const totals = [];
  let budget = limit;
  let size = 0;
  for (let i = 0; i < logs.length; i++) {
    const line = logs[i];
    check(typeof line === "string" && (size += line.length) <= 65536);
    const frame = stack.at(-1);
    // Program output is never a runtime event, even if the text looks like one.
    if (/^Program (log|data|return): /.test(line)) {
      check(frame);
      continue;
    }
    const start = invocation.exec(line);
    if (start) {
      check(Number(start[2]) === stack.length + 1 && !frame?.cost);
      if (!frame) check(instructions[totals.length]?.programId === start[1]);
      stack.push({ id: start[1], cost: 0, children: 0 });
      continue;
    }
    const usage = consumed.exec(line);
    if (usage) {
      const cost = Number(usage[2]);
      const available = Number(usage[3]);
      check(frame && usage[1] === frame.id && !frame.cost);
      check(cost >= frame.children && cost <= available && available <= budget);
      if (stack.length === 1) check(available === budget);
      frame.cost = cost;
      continue;
    }
    check(frame && success.exec(line)?.[1] === frame.id);
    stack.pop();
    const parent = stack.at(-1);
    if (parent) {
      // A native System CPI may log only invoke/success.
      check(frame.cost || frame.id === system);
      parent.children += frame.cost;
    } else {
      check(frame.cost);
      totals.push(frame.cost);
      budget -= frame.cost;
    }
  }
  check(
    !stack.length &&
      totals.length === instructions.length &&
      limit - budget === units,
  );
  return totals;
}

export function computeReport(input, { tx, report, first, index }) {
  const record = executionRecord(input, tx);
  const { meta, version } = record;
  check(version === 1 && meta?.err === null);
  if (Object.hasOwn(meta, "status")) {
    const keys = Object.keys(meta.status ?? {});
    check(keys.length === 1 && keys[0] === "Ok" && meta.status.Ok === null);
  }
  const slot = positive(record.slot);
  check(BigInt(slot) <= BigInt(report.validUntilSlot));
  const units = positive(meta.computeUnitsConsumed);
  // Only report headroom against an explicit, signed v1 budget.
  const limit = tx.config.computeUnitLimit;
  check(tx.config.mask & 4 && limit <= 1_400_000 && units <= limit);
  if (meta.loadedAddresses != null) {
    for (const keys of [
      ownField(meta.loadedAddresses, "readonly"),
      ownField(meta.loadedAddresses, "writable"),
    ])
      check(Array.isArray(keys) && !keys.length);
  }
  const values = costs(meta.logMessages, tx.instructions, limit, units);
  const stages = tx.instructions.map(({ programId }, i) => {
    let stage;
    if (i < first) stage = "setup";
    else if (i < index) stage = "verify";
    else if (i === index) stage = "advance";
    else if (i === index + 1) stage = "passthrough";
    else stage = "migration";
    const scheme = stage === "verify" ? report.members[i - first].scheme : null;
    return { index: i, programId, stage, scheme, units: values[i] };
  });
  return {
    transactionId: tx.transactionId,
    slot,
    units,
    limit,
    remaining: limit - units,
    verificationUnits: values
      .slice(first, index)
      .reduce((sum, n) => sum + n, 0),
    stages,
    envelopeVerified: true,
    signaturesChecked: false,
    instructionsBound: false,
    executionSource: "rpc",
    executionVerified: false,
    finalityVerified: false,
  };
}
