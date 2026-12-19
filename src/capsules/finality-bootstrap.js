// This adapter authenticates a replay export against an external file pin.
// It does not infer admitted stake from votes, live accounts or an RPC.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { address, fields } from "./wire.js";
import {
  finalityEpochDigest,
  parseFinalityRegistration,
} from "./finality-stake.js";
import {
  binary,
  createFinalityVerifier,
  loadEpochs,
  SIMD_0772,
} from "./finality-core.js";

const format = "qavvi.simd-0772.validator-replay.v1";
const maxU64 = (1n << 64n) - 1n;
const maxBytes = 64 * 1024 * 1024;
function check(ok, message) {
  if (!ok) throw Error(message);
}
function u64(value) {
  check(
    typeof value === "string" &&
      /^(0|[1-9][0-9]{0,19})$/.test(value) &&
      BigInt(value) <= maxU64,
    "Expected a canonical decimal u64.",
  );
  return BigInt(value);
}

function pinnedReplay(input, pin) {
  check(
    typeof pin === "string" && /^[0-9a-f]{64}$/.test(pin),
    "Supply an independently trusted replay SHA-256.",
  );
  check(
    input instanceof Uint8Array &&
      ArrayBuffer.isView(input) &&
      input.buffer instanceof ArrayBuffer &&
      input.byteLength > 0 &&
      input.byteLength <= maxBytes,
    "Expected up to 64 MiB of replay JSON bytes.",
  );
  const bytes = new Uint8Array(input);
  check(
    bytesToHex(sha256(bytes)) === pin,
    "Validator replay SHA-256 mismatch.",
  );
  try {
    const text = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(bytes);
    const replay = JSON.parse(text);
    // The export vocabulary contains only literal, whitespace-free ASCII
    // strings and small integer counts. Reject duplicate keys, alternative
    // escape forms and ambiguous numeric spellings even for pinned files.
    if (JSON.stringify(replay) === text.replace(/[ \n\t\r]+/g, ""))
      return replay;
  } catch {
    /* Never echo the supplied JSON. */
  }
  throw Error("Expected unambiguous UTF-8 replay JSON.");
}

// Solana EpochSchedule::custom. The schedule, not the first produced
// block in an epoch, determines inclusive slot ranges.
function schedule(input) {
  const { slotsPerEpoch, warmup } = fields(input, ["slotsPerEpoch", "warmup"]);
  const slots = u64(slotsPerEpoch);
  check(slots >= 32n && typeof warmup === "boolean", "Invalid epoch schedule.");
  let firstNormal = 0n;
  if (warmup) while (32n << firstNormal < slots) firstNormal++;
  const normalStart = (32n << firstNormal) - 32n;
  return (epoch) =>
    epoch < firstNormal
      ? (32n << epoch) - 32n
      : normalStart + (epoch - firstNormal) * slots;
}

function boundary(item, epoch, first, previous, admission) {
  const entry = fields(item, [
    "epoch",
    "firstSlot",
    "lastSlot",
    "selectionEpoch",
    "bankSlot",
    "parentSlot",
    "bankHash",
    "previousBoundaryHash",
    "admittedCount",
    "totalStake",
    "validators",
  ]);
  check(
    u64(entry.epoch) === epoch && u64(entry.selectionEpoch) === epoch - 1n,
    "Missing or out-of-order effective or selection epoch.",
  );
  check(
    u64(entry.firstSlot) === first(epoch) &&
      u64(entry.lastSlot) === first(epoch + 1n) - 1n,
    "Effective epoch slot bounds disagree with the schedule.",
  );
  const bankSlot = u64(entry.bankSlot);
  const parentSlot = u64(entry.parentSlot);
  check(
    bankSlot >= first(epoch - 1n) &&
      bankSlot < first(epoch) &&
      parentSlot >= first(epoch - 2n) &&
      parentSlot < first(epoch - 1n) &&
      bankSlot >= admission,
    "Expected the bank crossing the selection boundary.",
  );
  address(entry.bankHash);
  check(
    entry.previousBoundaryHash === (previous?.bankHash ?? null) &&
      (!previous || parentSlot >= previous.bankSlot),
    "Broken replay boundary sequence.",
  );
  check(
    Array.isArray(entry.validators) &&
      entry.validators.length > 0 &&
      entry.validators.length <= 2000 &&
      entry.admittedCount === entry.validators.length,
    "Invalid admitted validator count.",
  );
  return { entry, parentSlot, bankSlot, bankHash: entry.bankHash };
}

function validator(input, sample, history, registrationSlot) {
  const { voteAccount, effectiveStake, registration } = fields(input, [
    "voteAccount",
    "effectiveStake",
    "registration",
  ]);
  const { address, owner, dataBase64, lastWriteSlot } = fields(registration, [
    "address",
    "owner",
    "dataBase64",
    "lastWriteSlot",
  ]);
  const written = u64(lastWriteSlot);
  check(
    written >= registrationSlot && written <= sample.parentSlot,
    "Registration was not available before the selection bank.",
  );
  const publicKey = parseFinalityRegistration({
    voteAccount,
    address,
    owner,
    data: binary(dataBase64, [1316]),
  });
  const key = bytesToHex(sha256(publicKey));
  const prior = history.get(voteAccount);
  if (prior) {
    // A previously observed registration cannot acquire a different value
    // without a later write. Account for validators leaving and returning.
    check(
      written === prior.written
        ? key === prior.key
        : written >= prior.sampledAt,
      "Registration history changed before an earlier sample.",
    );
  }
  history.set(voteAccount, { key, written, sampledAt: sample.bankSlot });
  return {
    row: { voteAccount, stake: effectiveStake, publicKey },
    stake: u64(effectiveStake),
    changed: prior !== undefined && key !== prior.key,
  };
}

function overlap(previous, current) {
  if (!previous) return null;
  let before = 0n,
    after = 0n,
    accounts = 0;
  for (const [voteAccount, stake] of current.stakes) {
    if (!previous.stakes.has(voteAccount)) continue;
    accounts++;
    before += previous.stakes.get(voteAccount);
    after += stake;
  }
  return {
    accounts,
    previousStake: String(before),
    currentStake: String(after),
    canReachBothThresholds:
      5n * before >= 3n * previous.total && 5n * after >= 3n * current.total,
  };
}

function checkPrefix(trust, previous) {
  if (previous === undefined) return 0;
  createFinalityVerifier(previous);
  check(
    ["genesisHash", "shredVersion", "activationEpoch", "activationSlot"].every(
      (name) => previous[name] === trust[name],
    ) &&
      previous.epochDigests.length <= trust.epochDigests.length &&
      trust.epochDigests
        .slice(0, previous.epochDigests.length)
        .every(
          (pin, i) =>
            pin ===
            Object.getOwnPropertyDescriptor(previous.epochDigests, i)?.value,
        ),
    "Replay would replace or truncate previously trusted epochs.",
  );
  return previous.epochDigests.length;
}

/** Import every admitted account, starting with voting activation and
 * continuing through the epoch after the last block of interest. */
export function bootstrapFinality(replayBytes, expectedSha256, previousTrust) {
  const replay = fields(pinnedReplay(replayBytes, expectedSha256), [
    "format",
    "revision",
    "genesisHash",
    "shredVersion",
    "activationEpoch",
    "activationSlot",
    "registrationActivationSlot",
    "admissionActivationSlot",
    "epochSchedule",
    "epochs",
  ]);
  check(
    replay.format === format && replay.revision === SIMD_0772.revision,
    "Unsupported finality replay format or draft revision.",
  );
  const { genesisHash, shredVersion, activationEpoch, activationSlot } = replay;
  address(genesisHash);
  const activation = u64(activationEpoch);
  const first = schedule(replay.epochSchedule);
  const registration = u64(replay.registrationActivationSlot);
  const admission = u64(replay.admissionActivationSlot);
  const voting = u64(activationSlot);
  check(
    activation >= 2n &&
      first(activation) <= voting &&
      voting < first(activation + 1n) &&
      registration <= admission &&
      admission <= voting,
    "Inconsistent replay activation schedule.",
  );
  check(
    Array.isArray(replay.epochs) &&
      replay.epochs.length >= 2 &&
      replay.epochs.length <= 65536,
    "Supply all effective epochs from voting activation through the next epoch.",
  );
  const trust = {
    genesisHash,
    shredVersion,
    activationEpoch,
    activationSlot,
    epochDigests: [],
  };
  const epochs = [],
    boundaries = [];
  const banks = new Set(),
    history = new Map();
  let previous = null,
    rows = 0;
  for (const [i, input] of replay.epochs.entries()) {
    const sample = boundary(
      input,
      activation + BigInt(i),
      first,
      previous,
      admission,
    );
    check(!banks.has(sample.bankHash), "Duplicate replay bank hash.");
    banks.add(sample.bankHash);
    const {
      epoch,
      firstSlot,
      lastSlot,
      validators,
      admittedCount,
      totalStake,
    } = sample.entry;
    rows += admittedCount;
    check(rows <= 65536, "Too many validator records.");
    const record = { genesisHash, epoch, firstSlot, lastSlot, validators: [] };
    const current = {
      bankSlot: sample.bankSlot,
      bankHash: sample.bankHash,
      stakes: new Map(),
      total: 0n,
    };
    let rotations = 0;
    for (const input of validators) {
      const { row, stake, changed } = validator(
        input,
        sample,
        history,
        registration,
      );
      current.total += stake;
      current.stakes.set(row.voteAccount, stake);
      if (changed) rotations++;
      record.validators.push(row);
    }
    check(
      current.total === u64(totalStake),
      "Admitted stake does not match the replay total.",
    );
    // Also enforces unique accounts and keys and positive aggregate stake.
    trust.epochDigests.push(finalityEpochDigest(record));
    epochs.push({
      ...record,
      validators: record.validators.map((row) => ({
        ...row,
        publicKey: btoa(String.fromCharCode(...row.publicKey)),
      })),
    });
    boundaries.push({
      epoch,
      selectionEpoch: sample.entry.selectionEpoch,
      bankSlot: sample.entry.bankSlot,
      bankHash: sample.bankHash,
      admittedCount,
      totalStake,
      rotations,
      overlapWithPrevious: overlap(previous, current),
    });
    previous = current;
  }
  const retainedEpochs = checkPrefix(trust, previousTrust);
  loadEpochs(createFinalityVerifier(trust), epochs);
  return {
    trust,
    epochs,
    audit: {
      revision: SIMD_0772.revision,
      genesisHash,
      shredVersion,
      activationEpoch,
      activationSlot,
      registrationActivationSlot: replay.registrationActivationSlot,
      admissionActivationSlot: replay.admissionActivationSlot,
      replaySha256: expectedSha256,
      retainedEpochs,
      boundaries,
      validatorReplayVerified: false,
      networkActivationVerified: false,
      blockFinalityVerified: false,
    },
  };
}
