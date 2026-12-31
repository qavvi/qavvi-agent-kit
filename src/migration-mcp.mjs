import { extname } from "node:path";
import { inspectSolMigrationPair } from "./capsules/migration.js";
import { fields } from "./capsules/wire.js";
import { approvedPath, readPinned, validDigest } from "./pinned-mcp-file.mjs";
import { parseProjectJson } from "./project-json.mjs";

const invalid = "Invalid Edgenet migration files or pins.";
const settings = {
  approvalFile: "QAVVI_MIGRATION_APPROVAL_FILE",
  approvalSha256: "QAVVI_MIGRATION_APPROVAL_SHA256",
  fundingFile: "QAVVI_MIGRATION_FUNDING_FILE",
  paymentFile: "QAVVI_MIGRATION_PAYMENT_FILE",
};
const approvalLimit = 16 * 1024;
const resultLimit = 32 * 1024;

export function migrationFromEnvironment(env) {
  if (!Object.values(settings).some((key) => key in env)) return undefined;
  const config = {};
  for (const [name, key] of Object.entries(settings)) {
    const entry = Object.getOwnPropertyDescriptor(env, key);
    if (!entry?.enumerable || !Object.hasOwn(entry, "value") ||
        typeof entry.value !== "string" || !entry.value) throw Error(invalid);
    config[name] = entry.value;
  }
  return config;
}

function pins(config) {
  try {
    const { approvalFile, approvalSha256, fundingFile, paymentFile } = fields(config, Object.keys(settings));
    const paths = [approvalFile, fundingFile, paymentFile].map(approvedPath);
    if (!validDigest(approvalSha256) || new Set(paths).size !== 3 ||
        paths.some((file) => extname(file) !== ".json")) throw Error();
    return { approvalFile: paths[0], approvalSha256, fundingFile: paths[1], paymentFile: paths[2] };
  } catch {
    throw Error(invalid);
  }
}

function binary(text) {
  if (typeof text !== "string") throw Error();
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text) throw Error();
  return bytes;
}

// The operator approves exact bytes for each record and keeps the original
// terms separately. Never extract an expected key or wire from either report.
function parseApproval(bytes) {
  const { format, funding, native, lastSlot } = fields(parseProjectJson(bytes, approvalLimit),
    ["format", "funding", "native", "lastSlot"]);
  if (format !== "qavvi.edgenet-migration.v1" || !Number.isSafeInteger(lastSlot) || lastSlot < 1)
    throw Error();
  const { sha256: fundingDigest, plan, signature } = fields(funding, ["sha256", "plan", "signature"]);
  const terms = fields(plan, [
    "network", "genesisHash", "source", "destination", "publicKey", "message",
    "recentBlockhash", "lamports", "feeLamports", "maxFeeLamports", "slot",
  ]);
  const { sha256: paymentDigest, wire, ...order } = fields(native, [
    "sha256", "wire", "transactionId", "sender", "recipient", "lamports",
  ]);
  terms.message = binary(terms.message);
  terms.publicKey = binary(terms.publicKey);
  return {
    fundingDigest, paymentDigest, lastSlot,
    expected: {
      funding: { plan: terms, signature },
      native: { ...order, wire: binary(wire) },
    },
  };
}

export function createMigrationReader(config) {
  const { approvalFile, approvalSha256, fundingFile, paymentFile } = pins(config);
  return () => {
    try {
      const approval = readPinned(approvalFile, approvalSha256, approvalLimit);
      const { fundingDigest, paymentDigest, lastSlot, expected } = parseApproval(approval.bytes);
      const funding = readPinned(fundingFile, fundingDigest, resultLimit, approval.stat);
      const payment = readPinned(paymentFile, paymentDigest, resultLimit, approval.stat, funding.stat);
      // The SDK enforces the planning slot lower bound and strict transaction order.
      const pair = inspectSolMigrationPair(funding.bytes, payment.bytes, expected);
      if (pair.native.slot > lastSlot) throw Error();
      return {
        scope: "archived-edgenet-migration",
        approvalDigestChecked: true,
        recordDigestsChecked: true,
        signaturesVerified: true,
        balanceReplayVerified: true,
        fundedSenderMatched: true,
        reportedSlotsInWindow: true,
        order: pair.order,
        finalized: false,
        executionVerified: false,
        settlementVerified: false,
        currentAuthorityVerified: false,
        fundProvenanceVerified: false,
      };
    } catch (error) {
      if (error?.code === "QAVVI_ORDER_UNKNOWN")
        throw Error("Cannot establish migration order without both transaction indexes.");
      throw Error("Could not verify the approved Edgenet migration.");
    }
  };
}
