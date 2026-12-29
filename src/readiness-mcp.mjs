import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync } from "node:fs";
import { extname, isAbsolute, resolve } from "node:path";
import { readPacket } from "../cli/vote-input.mjs";
import { assessReadiness } from "./capsules/readiness.js";
import { signedWireFromJson } from "./capsules/readiness-execution.js";
import { address } from "./capsules/wire.js";

export function readinessFromEnvironment(env) {
  const file = env.QAVVI_READINESS_FILE;
  const sha256 = env.QAVVI_READINESS_SHA256;
  const expectedFeePayer = env.QAVVI_READINESS_FEE_PAYER;
  if ([file, sha256, expectedFeePayer].every((value) => value === undefined))
    return undefined;
  return { file, sha256, expectedFeePayer };
}

// Capture the operator's pins once. An unset, inherited or computed property
// must not silently disable a check or change it between calls.
export function createReadinessReader(config) {
  let file, sha256, expectedFeePayer, json;
  try {
    if (Reflect.ownKeys(config).length !== 3) throw Error();
    const own = Object.getOwnPropertyDescriptors(config);
    file = own.file?.value;
    sha256 = own.sha256?.value;
    expectedFeePayer = address(own.expectedFeePayer?.value);
    if (
      !isAbsolute(file) ||
      resolve(file) !== file ||
      file.includes("\0") ||
      ![".bin", ".json"].includes(extname(file)) ||
      typeof sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(sha256)
    ) throw Error();
    json = extname(file) === ".json";
    // Match the macOS aliases accepted by the public payment CLI.
    if (process.platform === "darwin" && /^\/(tmp|var)\//.test(file))
      file = "/private" + file;
  } catch {
    throw Error("Invalid readiness file or pins.");
  }

  return () => {
    try {
      if (!constants.O_NOFOLLOW || !constants.O_NONBLOCK) throw Error();
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n || realpathSync(file) !== file)
        throw Error();
      // Only parse the same bounded buffer whose exact digest was approved.
      const bytes = readPacket(file, json ? 65536 : 8192, stat);
      if (createHash("sha256").update(bytes).digest("hex") !== sha256)
        throw Error();
      const wire = json ? signedWireFromJson(bytes) : bytes;
      const { inspection: tx, passesPolicy, issues } = assessReadiness(wire, {
        expectedFeePayer,
        requireMlDsa44Payer: true,
      });

      // Do not forward raw inspection data, RPC metadata or operator pins.
      return {
        scope: "signed-transaction-only",
        signaturesVerified: tx.signaturesVerified,
        feePayerMatched: true,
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
