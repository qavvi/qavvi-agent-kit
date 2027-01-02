// Repository-only test operator. No wallet, RPC, recipient or amount options.
// This measures direct System transfers, without a Capsule or hardware review.
import { writeFileSync, renameSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  assembleEdgenetTransfer,
  buildEdgenetTransfer,
  edgenetFee,
  edgenetGenesis,
  inspectEdgenetMessage,
} from "../../src/capsules/edgenet.js";
import { createTransferMessage } from "../../src/capsules/transfer.js";
import { ownField } from "../../src/capsules/readiness-archive.js";
import { deriveMlDsa44Address } from "../../src/capsules/typed-signers.js";
import {
  PilotError,
  check,
  checkPilotCompute,
  pin,
  rpc,
  submitOnce,
  waitFor,
} from "./edgenet-pilot-rpc.mjs";

const lamports = 1_000_000;
const pollMs = 150;
const timeoutMs = 60_000;
const minSpacingMs = 1000;
const warmupIterations = 5;
const final = { commitment: "finalized" };
const b64 = (value) => Buffer.from(value).toString("base64");
const now = () => new Date().toISOString();
const elapsed = (start) => Number((performance.now() - start).toFixed(6));
const reason = (error) =>
  error instanceof PilotError ? error.message : "Local or RPC operation failed";
const slotAtLeast = (slot, floor) =>
  Number.isSafeInteger(slot) && slot >= floor;

function makeReport(pairs, keys) {
  const transferLamports = 1_000_000 + pairs * (lamports + edgenetFee);
  return {
    schema: "qavvi.edgenet.benchmark.v1",
    network: "edgenet",
    genesisHash: edgenetGenesis,
    rpc: "https://edgenet.solana.com",
    rpcVersion: null,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    startedAt: now(),
    finishedAt: null,
    pairs,
    lamports,
    pollMs,
    timeoutMs,
    minSpacingMs,
    warmupIterations,
    senders: {
      ed25519: bs58.encode(keys.ed25519.publicKey),
      mlDsa44: deriveMlDsa44Address(keys.mlDsa44.publicKey).address,
    },
    recipient: bs58.encode(keys.recipient.publicKey),
    funding: {
      airdrop: null,
      faucetLamports: transferLamports * 2 + edgenetFee,
      transferLamports,
      transactionId: null,
      record: null,
    },
    attempts: [],
    error: null,
  };
}

function attempt(report, pair, order, scheme) {
  return {
    pair,
    order,
    scheme,
    sender: report.senders[scheme],
    recipient: report.recipient,
    lamports,
    transactionId: null,
    wireBase64: null,
    wireBytes: null,
    base64Bytes: null,
    messageBytes: null,
    signatureBytes: null,
    signMs: null,
    verifyMs: null,
    sentAt: null,
    acceptMs: null,
    processedMs: null,
    confirmedMs: null,
    finalizedMs: null,
    firstStatus: null,
    observations: [],
    slot: null,
    feeLamports: null,
    computeUnitsConsumed: null,
    status: "pending",
    error: null,
    record: null,
  };
}

// Only the primitive operations are timed. Assembly (including the kit's
// independent verification of the v2 wire) is outside both measurements.
function signAndVerify(scheme, key, sender, message) {
  const native = scheme === "mlDsa44";
  const algo = native ? ml_dsa44 : ed25519;
  const options = native ? { context: bs58.decode(sender) } : undefined;
  const beforeSign = performance.now();
  const signature = algo.sign(message, key.secretKey, options);
  const signMs = elapsed(beforeSign);
  const beforeVerify = performance.now();
  const ok = algo.verify(signature, message, key.publicKey, options);
  const verifyMs = elapsed(beforeVerify);
  check(ok, "Signature verification failed");
  return { signature, signMs, verifyMs };
}

async function prepare(row, key, minContextSlot, used) {
  await pin();
  const commitment = "confirmed";
  // Adjacent pairs can use the same payer twice. Never reuse a message.
  const block = await waitFor(async () => {
    const latest = await rpc("getLatestBlockhash", [
      { commitment, minContextSlot },
    ]);
    check(
      slotAtLeast(latest?.context?.slot, minContextSlot),
      "Stale blockhash",
    );
    return used.has(latest.value.blockhash) ? null : latest;
  });
  const blockhash = block.value.blockhash;
  used.add(blockhash);
  const native = row.scheme === "mlDsa44";
  const terms = {
    sender: row.sender,
    recipient: row.recipient,
    lamports: String(row.lamports),
  };
  const message = native
    ? buildEdgenetTransfer({ ...terms, blockhash })
    : createTransferMessage({
        ...terms,
        recentBlockhash: blockhash,
        format: "legacy",
      });
  const quote = await rpc("getFeeForMessage", [
    b64(message),
    { commitment, minContextSlot: block.context.slot },
  ]);
  check(
    quote?.value === edgenetFee &&
      slotAtLeast(quote.context?.slot, block.context.slot),
    "Unexpected fee or stale quote",
  );
  const { signature, signMs, verifyMs } = signAndVerify(
    row.scheme,
    key,
    row.sender,
    message,
  );
  const wire = native
    ? assembleEdgenetTransfer({ message, publicKey: key.publicKey, signature })
    : Buffer.concat([Buffer.of(1), signature, message]);
  const wireBase64 = b64(wire);
  Object.assign(row, {
    transactionId: native
      ? inspectEdgenetMessage(message).transactionId
      : bs58.encode(signature),
    wireBase64,
    wireBytes: wire.length,
    base64Bytes: wireBase64.length,
    messageBytes: message.length,
    signatureBytes: signature.length,
    signMs,
    verifyMs,
  });
  return quote.context.slot;
}

function checkRecord(row, record, before, to, minSlot) {
  const { meta, slot, transaction, version } = record;
  const units = ownField(meta, "computeUnitsConsumed") ?? null;
  check(
    slotAtLeast(slot, minSlot) &&
      version === (row.scheme === "mlDsa44" ? 2 : "legacy") &&
      Array.isArray(transaction) &&
      transaction.length === 2 &&
      transaction[0] === row.wireBase64 &&
      transaction[1] === "base64" &&
      meta?.err === null &&
      meta.fee === edgenetFee &&
      meta.preBalances?.length === 3 &&
      meta.postBalances?.length === 3 &&
      meta.preBalances[0] === before &&
      meta.preBalances[1] === to &&
      meta.postBalances[0] === before - row.lamports - edgenetFee &&
      meta.postBalances[1] === to + row.lamports &&
      meta.preBalances[2] === meta.postBalances[2] &&
      (units === null || slotAtLeast(units, 1)),
    "Unexpected finalized wire, execution, fee or balance",
  );
  checkPilotCompute(row.wireBase64, units, meta);
  return units;
}

async function fund(report, key, save) {
  await pin();
  const version = await rpc("getVersion");
  check(
    typeof version?.["solana-core"] === "string" &&
      Number.isSafeInteger(version["feature-set"]),
    "Invalid cluster version",
  );
  report.rpcVersion = {
    "solana-core": version["solana-core"],
    "feature-set": version["feature-set"],
  };
  const reserve = await rpc("getMinimumBalanceForRentExemption", [0, final]);
  check(
    slotAtLeast(reserve, 1) && reserve <= 1_000_000,
    "Unexpected rent reserve",
  );
  const { funding, senders, recipient } = report;
  const addresses = [senders.ed25519, senders.mlDsa44, recipient];
  const accounts = await rpc("getMultipleAccounts", [
    addresses,
    { ...final, encoding: "base64" },
  ]);
  check(
    new Set(addresses).size === 3 &&
      accounts?.value?.length === 3 &&
      accounts.value.every((value) => value === null),
    "Expected fresh test addresses",
  );
  await pin();
  const id = await rpc("requestAirdrop", [
    senders.ed25519,
    funding.faucetLamports,
    final,
  ]);
  check(
    typeof id === "string" &&
      id.length <= 88 &&
      bs58.decodeUnsafe(id)?.length === 64,
    "Unexpected faucet ID",
  );
  funding.airdrop = id;
  save();
  const funded = await waitFor(async () => {
    const result = await rpc("getBalance", [senders.ed25519, final]);
    return result.value ? result : null;
  });
  check(
    funded.value === funding.faucetLamports &&
      slotAtLeast(funded.context?.slot, 1),
    "Unexpected test funding",
  );
  const split = {
    scheme: "ed25519",
    sender: senders.ed25519,
    recipient: senders.mlDsa44,
    lamports: funding.transferLamports,
  };
  const slot = await prepare(split, key, funded.context.slot, new Set());
  funding.transactionId = split.transactionId;
  save();
  const record = await submitOnce(
    split.wireBase64,
    split.transactionId,
    Date.now() + 45_000,
    slot,
  );
  checkRecord(split, record, funding.faucetLamports, 0, slot);
  funding.record = record;
  save();
}

const stages = ["processed", "confirmed", "finalized"];
async function observe(row, start, minSlot) {
  let slot = null;
  for (;;) {
    check(elapsed(start) < timeoutMs, "Status observation timed out");
    const result = await rpc("getSignatureStatuses", [[row.transactionId]]);
    const ms = elapsed(start);
    check(ms <= timeoutMs, "Status observation timed out");
    check(
      Array.isArray(result?.value) && result.value.length === 1,
      "Malformed status response",
    );
    const value = result.value[0];
    const status = value?.confirmationStatus ?? null;
    row.observations.push({ ms, status, slot: value?.slot ?? null });
    if (value !== null) {
      const rank = stages.indexOf(status);
      check(
        rank >= 0 &&
          slotAtLeast(value.slot, minSlot) &&
          (slot === null || slot === value.slot),
        "Invalid status or changed execution slot",
      );
      check(value.err === null, "Transaction execution failed");
      slot = value.slot;
      row.firstStatus ??= status;
      // If a poll skips a stage, the first higher stage supplies its upper
      // bound. The observations retain exactly what this client saw.
      for (let i = 0; i <= rank; i++) row[stages[i] + "Ms"] ??= ms;
      if (status === "finalized") return slot;
    }
    await delay(pollMs);
  }
}

async function sendMeasured(row, minContextSlot, state, save) {
  await pin();
  const sim = await rpc("simulateTransaction", [
    row.wireBase64,
    {
      encoding: "base64",
      sigVerify: true,
      replaceRecentBlockhash: false,
      commitment: "confirmed",
      minContextSlot,
    },
  ]);
  check(slotAtLeast(sim?.context?.slot, minContextSlot), "Stale simulation");
  if (sim.value?.err != null) {
    row.status = "failed";
    row.error = "Simulation rejected before submission";
    return;
  }
  check(
    sim.value?.err === null &&
      Object.hasOwn(sim.value, "unitsConsumed") &&
      slotAtLeast(sim.value.unitsConsumed, 1),
    "Malformed simulation",
  );
  checkPilotCompute(row.wireBase64, sim.value.unitsConsumed, sim.value);
  const params = [
    row.wireBase64,
    {
      encoding: "base64",
      skipPreflight: false,
      preflightCommitment: "confirmed",
      maxRetries: 0,
      minContextSlot: sim.context.slot,
    },
  ];
  // Checkpoint the ID and wire before submitting. No file I/O in the timed window.
  save();
  row.sentAt = now();
  const start = performance.now();
  state.lastSend = start;
  const id = await rpc("sendTransaction", params);
  const accepted = elapsed(start);
  check(id === row.transactionId, "Unexpected transaction identifier");
  row.acceptMs = accepted;
  const slot = await observe(row, start, sim.context.slot);
  const record = await waitFor(() =>
    rpc("getTransaction", [
      id,
      { ...final, encoding: "base64", maxSupportedTransactionVersion: 2 },
    ]),
  );
  await pin();
  check(slot === record.slot, "Finalized slot mismatch");
  const computeUnitsConsumed = checkRecord(
    row,
    record,
    state[row.scheme],
    state.to,
    slot,
  );
  state[row.scheme] -= lamports + edgenetFee;
  state.to += lamports;
  state.slot = slot;
  Object.assign(row, {
    status: "finalized",
    record,
    slot,
    feeLamports: record.meta.fee,
    computeUnitsConsumed,
  });
}

async function measure(report, keys, save) {
  const schemes = ["ed25519", "mlDsa44"];
  for (let i = 0; i < warmupIterations; i++) {
    for (const scheme of schemes) {
      const dummy = new Uint8Array(scheme === "ed25519" ? 150 : 164);
      signAndVerify(scheme, keys[scheme], report.senders[scheme], dummy);
    }
  }
  const { transferLamports, record } = report.funding;
  const state = {
    ed25519: transferLamports,
    mlDsa44: transferLamports,
    to: 0,
    slot: record.slot,
    lastSend: performance.now(),
  };
  const used = new Set();
  for (let pair = 1; pair <= report.pairs; pair++) {
    for (const order of [1, 2]) {
      const scheme = schemes[(pair + order) % 2];
      const row = attempt(report, pair, order, scheme);
      report.attempts.push(row);
      try {
        const remaining = minSpacingMs - elapsed(state.lastSend);
        if (remaining > 0) await delay(Math.ceil(remaining));
        const slot = await prepare(row, keys[scheme], state.slot, used);
        await sendMeasured(row, slot, state, save);
      } catch (error) {
        row.status = "failed";
        row.error = reason(error);
        throw error;
      } finally {
        save();
        console.log(pair, order, scheme, row.status, row.transactionId);
      }
    }
  }
}

// Reserve a new private output file. Subsequent snapshots replace it atomically.
export async function runBenchmark(args) {
  const { values } = parseArgs({
    args,
    options: {
      "send-on-edgenet": { type: "boolean" },
      pairs: { type: "string" },
      out: { type: "string" },
    },
  });
  check(
    values["send-on-edgenet"] &&
      /^[1-9][0-9]?$/.test(values.pairs) &&
      Number(values.pairs) <= 32 &&
      values.out &&
      args.length === 5,
    "Invalid benchmark arguments",
  );
  const keys = {
    ed25519: ed25519.keygen(),
    mlDsa44: ml_dsa44.keygen(),
    recipient: ed25519.keygen(),
  };
  try {
    const report = makeReport(Number(values.pairs), keys);
    const snapshot = () => JSON.stringify(report, null, 2) + "\n";
    const options = { flag: "wx", mode: 0o600, flush: true };
    const save = () => {
      const tmp = values.out + "." + crypto.randomUUID();
      writeFileSync(tmp, snapshot(), options);
      renameSync(tmp, values.out);
    };
    writeFileSync(values.out, snapshot(), options);
    try {
      await fund(report, keys.ed25519, save);
      await measure(report, keys, save);
    } catch (error) {
      report.error = reason(error);
      throw error;
    } finally {
      report.finishedAt = now();
      save();
    }
    return report;
  } finally {
    for (const key of Object.values(keys)) key.secretKey.fill(0);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  if (!process.argv[2] || process.argv[2] === "--help") {
    console.log(
      "node examples/solana/benchmark-run.mjs --send-on-edgenet --pairs 10 --out run.json",
    );
    console.log(
      "Use 1 to 32 pairs. Requests Edgenet faucet funds for disposable test keys only.",
    );
  } else {
    try {
      const report = await runBenchmark(process.argv.slice(2));
      if (report.attempts.some((row) => row.status !== "finalized"))
        process.exitCode = 1;
    } catch (error) {
      console.error(
        reason(error) +
          ". Check the output file and recorded IDs before any other action.",
      );
      process.exitCode = 1;
    }
  }
}
