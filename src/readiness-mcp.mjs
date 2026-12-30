import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { readPacket } from "../cli/vote-input.mjs";
import {
  assessReadiness, parseReadinessRecord, verifyReadinessExecution, verifyReadinessTransferBudget,
} from "./capsules/readiness.js";
import { signedWireFromJson, transferPin } from "./capsules/readiness-execution.js";
import { address, amount, fields } from "./capsules/wire.js";

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const validDigest = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function wirePin(descriptor) {
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value") || !validDigest(descriptor.value))
    throw Error("Invalid readiness file or pins.");
  return descriptor.value;
}

function slotWindow(input) {
  const bounds = fields(input, ["firstSlot", "lastSlot"]);
  const { firstSlot, lastSlot } = bounds;
  if (!Number.isSafeInteger(firstSlot) || !Number.isSafeInteger(lastSlot) ||
      firstSlot < 1 || lastSlot < firstSlot)
    throw Error("Invalid readiness file or pins.");
  return Object.freeze(bounds);
}

const validCount = (n) => Number.isSafeInteger(n) && n >= 0 && !Object.is(n, -0);

function countFromEnvironment(env, key) {
  const entry = Object.getOwnPropertyDescriptor(env, key);
  if (!entry?.enumerable || !Object.hasOwn(entry, "value") ||
      typeof entry.value !== "string" || !/^(0|[1-9][0-9]{0,15})$/.test(entry.value) ||
      !Number.isSafeInteger(Number(entry.value)))
    throw Error("Invalid readiness file or pins.");
  return Number(entry.value);
}

export function readinessFromEnvironment(env) {
  const base = [
    "QAVVI_READINESS_FILE", "QAVVI_READINESS_SHA256", "QAVVI_READINESS_FEE_PAYER",
  ];
  const order = [
    "QAVVI_READINESS_SENDER", "QAVVI_READINESS_RECIPIENT", "QAVVI_READINESS_LAMPORTS",
  ];
  const limit = "QAVVI_READINESS_MAX_FEE_LAMPORTS";
  const compute = "QAVVI_READINESS_MAX_COMPUTE_UNITS";
  const slots = ["QAVVI_READINESS_FIRST_SLOT", "QAVVI_READINESS_LAST_SLOT"];
  const senderFlag = "QAVVI_READINESS_REQUIRE_ML_SENDER";
  const wire = "QAVVI_READINESS_WIRE_SHA256";
  const supplied = (key) => key in env;
  const value = (key) => Object.getOwnPropertyDescriptor(env, key)?.value;
  // Even one empty setting must trigger validation of its whole group.
  const hasOrder = order.some(supplied);
  const hasLimit = supplied(limit);
  const hasCompute = supplied(compute);
  const hasWindow = slots.some(supplied);
  const hasSenderFlag = supplied(senderFlag);
  const hasWire = supplied(wire);
  if (!hasWire && !hasSenderFlag && !hasLimit && !hasCompute && !hasWindow && !hasOrder && !base.some(supplied))
    return undefined;
  const [file, sha256, expectedFeePayer] = base.map(value);
  const config = {
    file, sha256, expectedFeePayer,
    ...(hasCompute && { maxComputeUnits: countFromEnvironment(env, compute) }),
  };
  if (hasWire) config.wireSha256 = wirePin(Object.getOwnPropertyDescriptor(env, wire));
  if (hasOrder) {
    const [sender, recipient, lamports] = order.map(value);
    config.expectedSolTransfer = { sender, recipient, lamports };
  }
  if (hasLimit) config.maxFeeLamports = value(limit);
  if (hasWindow) {
    const [firstSlot, lastSlot] = slots.map((key) => countFromEnvironment(env, key));
    config.paymentSlotWindow = slotWindow({ firstSlot, lastSlot });
  }
  if (hasSenderFlag) {
    const flag = Object.getOwnPropertyDescriptor(env, senderFlag);
    if (!flag?.enumerable || !Object.hasOwn(flag, "value") || (flag.value !== "true" && flag.value !== "false"))
      throw Error("Invalid readiness file or pins.");
    config.requireMlDsa44Sender = flag.value === "true";
  }
  return config;
}

// Capture the operator's pins once. An unset, inherited or computed property
// must not silently disable a check or change it between calls.
export function createReadinessReader(config) {
  let file, sha256, wireSha256, expectedFeePayer, expectedSolTransfer, json, budget, bounds;
  let maxComputeUnits;
  let requireMlDsa44Sender = false;
  try {
    expectedSolTransfer = transferPin(config);
    const hasLimit = "maxFeeLamports" in config;
    const hasCompute = "maxComputeUnits" in config;
    const hasWindow = "paymentSlotWindow" in config;
    const hasSenderFlag = "requireMlDsa44Sender" in config;
    const hasWire = "wireSha256" in config;
    const count = 3 + [expectedSolTransfer, hasLimit, hasCompute, hasWindow, hasSenderFlag, hasWire].filter(Boolean).length;
    const own = Object.getOwnPropertyDescriptors(config);
    if (Reflect.ownKeys(own).length !== count) throw Error();
    file = own.file?.value;
    sha256 = own.sha256?.value;
    if (hasWire) {
      if (!Object.hasOwn(own, "wireSha256")) throw Error();
      wireSha256 = wirePin(own.wireSha256);
    }
    expectedFeePayer = address(own.expectedFeePayer?.value);
    if (
      !isAbsolute(file) ||
      resolve(file) !== file ||
      file.includes("\0") ||
      ![".bin", ".json"].includes(extname(file)) ||
      !validDigest(sha256)
    ) throw Error();
    json = extname(file) === ".json";
    if (hasCompute) {
      if (!json || !Object.hasOwn(own, "maxComputeUnits")) throw Error();
      const cap = own.maxComputeUnits;
      if (!cap.enumerable || !Object.hasOwn(cap, "value") || !validCount(cap.value)) throw Error();
      maxComputeUnits = cap.value;
    }
    if (hasWindow) {
      if (!json || !expectedSolTransfer || !Object.hasOwn(own, "paymentSlotWindow")) throw Error();
      const pin = own.paymentSlotWindow;
      if (!pin.enumerable || !Object.hasOwn(pin, "value")) throw Error();
      bounds = slotWindow(pin.value);
    }
    if (hasSenderFlag) {
      if (!Object.hasOwn(own, "requireMlDsa44Sender")) throw Error();
      const flag = own.requireMlDsa44Sender;
      if (!flag.enumerable || !Object.hasOwn(flag, "value") ||
          typeof flag.value !== "boolean" || (flag.value && !expectedSolTransfer))
        throw Error();
      requireMlDsa44Sender = flag.value;
    }
    if (hasLimit) {
      if (!json || !expectedSolTransfer || !own.maxFeeLamports?.enumerable) throw Error();
      const maxFeeLamports = own.maxFeeLamports.value;
      amount(maxFeeLamports);
      budget = { expectedFeePayer, expectedSolTransfer, maxFeeLamports };
    }
    // Match the macOS aliases accepted by the public payment CLI.
    if (process.platform === "darwin" && /^\/(tmp|var)\//.test(file))
      file = "/private" + file;
  } catch {
    throw Error("Invalid readiness file or pins.");
  }

  const needsReplay = Boolean(budget || bounds) || maxComputeUnits !== undefined;
  return () => {
    try {
      if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || realpathSync(file) !== file)
        throw Error();
      // Only parse the same bounded buffer whose exact digest was approved.
      const bytes = readPacket(file, json ? 65536 : 8192, stat);
      if (digest(bytes) !== sha256) throw Error();
      // Bind the reviewed signature bytes separately from the archive that carries them.
      let wire = bytes, record;
      if (needsReplay) ({ wire, record } = parseReadinessRecord(bytes));
      else if (json) wire = signedWireFromJson(bytes);
      if (wireSha256 && digest(wire) !== wireSha256) throw Error();
      let replay;
      if (budget) replay = verifyReadinessTransferBudget(wire, record, budget);
      else if (needsReplay) replay = verifyReadinessExecution(wire, record);
      const { inspection: tx, solSenderScheme, passesPolicy, issues } = assessReadiness(wire, {
        expectedFeePayer,
        ...(expectedSolTransfer && { expectedSolTransfer, requireMlDsa44Sender }),
        requireMlDsa44Payer: true,
      });
      // The RPC reports the slot. Only compare it for a successful replay of the pinned order.
      if (bounds && (replay.execution !== "success" || replay.verification !== "system-transfers" ||
          replay.transfers.length !== 1 || !replay.balanceReplayVerified ||
          !Number.isSafeInteger(replay.slot) || replay.slot < bounds.firstSlot || replay.slot > bounds.lastSlot))
        throw Error();

      if (maxComputeUnits !== undefined) {
        // Match the CI check on the original JSON number, even for an archive
        // format whose replay reader can normalize decimal strings.
        const used = Object.hasOwn(record.meta, "computeUnitsConsumed") ? record.meta.computeUnitsConsumed : null;
        if (replay.execution !== "success" || !replay.balanceReplayVerified ||
            !validCount(used) || used !== replay.computeUnitsConsumed || used > maxComputeUnits)
          throw Error();
      }

      // Do not forward raw inspection data, RPC metadata or operator pins.
      return {
        scope: replay ? "signed-transaction-and-reported-balances" : "signed-transaction-only",
        ...(wireSha256 && { wireDigestChecked: true }),
        ...(replay && { balanceReplayVerified: replay.balanceReplayVerified }),
        ...(budget && { feeWithinLimit: replay.transferBudget.feeWithinLimit }),
        ...(bounds && { reportedSlotInWindow: true }),
        ...(maxComputeUnits !== undefined && { reportedComputeWithinLimit: true }),
        signaturesVerified: tx.signaturesVerified,
        feePayerMatched: true,
        ...(expectedSolTransfer && {
          solTransferMatched: true, solSenderScheme, requiresMlDsa44Sender: requireMlDsa44Sender,
        }),
        feePayerScheme: tx.feePayerScheme,
        format: tx.format,
        mlDsa44: tx.mlDsa44,
        ed25519: tx.ed25519,
        wireBytes: tx.wireBytes,
        projectedBytes: tx.projection?.wireBytes ?? null,
        remainingBytes: tx.projection?.remainingBytes ?? null,
        requiresMlDsa44Payer: true,
        passesPolicy,
        issues,
        executionVerified: false,
        settlementVerified: false,
        currentAuthorityVerified: false,
      };
    } catch {
      throw Error("Could not verify the approved readiness file.");
    }
  };
}
