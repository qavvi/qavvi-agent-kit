#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { readPacket } from "./vote-input.mjs";
import { decodeRecordJson } from "../src/capsules/readiness-archive.js";
import { amount } from "../src/capsules/wire.js";
import {
  assessReadiness,
  benchmarkEdgenet,
  fetchReadinessExecution,
  parseReadinessRecord,
  signedBytesFromRecord,
  verifyReadinessExecution,
  verifyReadinessTransferBudget,
  lookupEdgenetExecution,
} from "../src/capsules/readiness.js";

const usage = `qavvi-readiness signed.bin [--record result.json | --rpc] [--save-record new.json]
qavvi-readiness result.json
qavvi-readiness --id EDGENET_ID [--save-record new.json]

Optional flags
  --expect-id ID     Match a local file to a known transaction ID before any network read
  --expect-fee-payer ADDRESS
                     Require this signer to pay fees in a local transaction.
                     Print account indices in place of addresses in the report.
  --expect-sender ADDRESS --expect-recipient ADDRESS --expect-lamports DECIMAL
                     Supply all three to match one signed SOL transfer in a local file.
                     Use a positive integer without leading zeros. The report shows
                     account indices in place of addresses.
  --max-fee-lamports DECIMAL
                     Require the payer and all three transfer pins, successful balance
                     replay and a reported fee at or below this positive integer.
                     Supply a JSON record, --record or --rpc.
  --transaction-sha256 HEX
                     Pin the entire local binary or JSON file, including with --wire-only
  --record-sha256 HEX
                     Also pin a separate --record file
  --require-evidence-pins
                     Require pins even if both digest flags are omitted. Any pin requires
                     all local inputs to be pinned. Use 64 lowercase hex digits per file.
  --wire-only        Inspect only signed bytes in a JSON record, ignoring execution data
  --min-free N       Require N free bytes after migrating all signers (default 0)
  --require-ml       Require all current signatures to be ML-DSA-44
  --require-ml-payer Require the current fee payer to use ML-DSA-44
  --require-ml-sender
                     Require the signed SOL sender to use ML-DSA-44. Supply all
                     three transfer pins. A failed signer or size policy skips
                     RPC, record saves, VM replay and simulation in this mode.
  --signer-plan LIST Estimate a v2 layout in signer order, e.g. ML-DSA-44,Ed25519
                     Payer first. No ML downgrades. Policy checks stay unchanged.
  --require-replay   Require successful supported local balance checks
  --replay           Execute a supported SOL transfer in local LiteSVM
  --max-vm-compute-units N
                     Limit measured LiteSVM units, including a zero limit. Require
                     --replay and a pinned local record. Implies --gate-network.
                     For v2 this measures only a legacy reconstruction.
  --gate-network     Require local input. Skip requested RPC and simulation on
                     signer or size policy failure. Skip simulation on failed
                     execution or missing required balance replay. Cannot use --id.
  --simulate N       Send a signature-stripped copy to Edgenet for 1 to 10 simulations
  --rpc              Read the signed payment's finalized Edgenet record
  --record FILE      Match a base64 getTransaction result to your own bytes

The default check is offline. --id and --rpc disclose the transaction ID. Simulation
shares accounts and instruction data, including embedded signatures. Nothing is
broadcast. Reports contain public identifiers. Never supply wallet key files.
Exit 0 passes the requested checks, 1 fails a policy or execution check, 2 indicates
invalid input or a check that could not complete.`;
const valid = (ok) => {
  if (!ok) throw Error("Invalid input.");
};
function read(name, limit, pin, role) {
  if (pin !== undefined) {
    phase = "verify the " + role + " file checksum";
    const file = lstatSync(name, { bigint: true });
    valid(file.isFile() && file.nlink === 1n);
    // Hash and parse the same bounded read, even if the path is replaced.
    const bytes = readPacket(name, limit, file);
    valid(createHash("sha256").update(bytes).digest("hex") === pin);
    phase = "read input";
    return bytes;
  }
  const stat = statSync(name);
  valid(stat.isFile() && stat.size > 0 && stat.size <= limit);
  const bytes = readFileSync(name);
  valid(bytes.length <= limit);
  return bytes;
}
const count = (s, max, min = 0) => {
  valid(/^(0|[1-9][0-9]{0,15})$/.test(s));
  const n = Number(s);
  valid(Number.isSafeInteger(n) && n >= min && n <= max);
  return n;
};
let phase = "read input";
async function run() {
  const str = { type: "string" },
    flag = { type: "boolean" };
  const {
    values: v,
    positionals: p,
    tokens,
  } = parseArgs({
    allowPositionals: true,
    tokens: true,
    options: {
      "transaction-sha256": str,
      "record-sha256": str,
      "require-evidence-pins": flag,
      "wire-only": flag,
      "min-free": str,
      "require-ml": flag,
      "require-ml-payer": flag,
      "require-ml-sender": flag,
      "signer-plan": str,
      "require-replay": flag,
      "max-vm-compute-units": str,
      "gate-network": flag,
      simulate: str,
      record: str,
      rpc: flag,
      replay: flag,
      id: str,
      "expect-id": str,
      "expect-fee-payer": str,
      "expect-sender": str,
      "expect-recipient": str,
      "expect-lamports": str,
      "max-fee-lamports": str,
      "save-record": str,
    },
  });
  valid(
    tokens.filter((t) => t.kind === "option").length === Object.keys(v).length,
  );
  const minFreeBytes = count(v["min-free"] ?? "0", 8192);
  const plan = v["signer-plan"];
  // Reject invalid lists before any optional Edgenet lookup. The SDK
  // binds positions to the verified transaction once we have the bytes.
  if (plan !== undefined)
    valid(/^(?:ML-DSA-44|Ed25519)(?:,(?:ML-DSA-44|Ed25519)){0,11}$/.test(plan));
  const samples = v.simulate === undefined ? 0 : count(v.simulate, 10, 1);
  let maxVmComputeUnits;
  if (v["max-vm-compute-units"] !== undefined) {
    phase = "validate the local VM compute limit and replay options";
    maxVmComputeUnits = count(v["max-vm-compute-units"], Number.MAX_SAFE_INTEGER);
    valid(v.replay && !v.rpc && !v["wire-only"] && v.id === undefined);
    valid(v.record || p[0]?.toLowerCase().endsWith(".json"));
    phase = "read input";
  }
  const gateNetwork = v["gate-network"] || maxVmComputeUnits !== undefined;
  // Looking up bytes by ID would disclose the ID before a local verdict.
  valid(!gateNetwork || v.id === undefined);
  const expectedTransactionId = v["expect-id"];
  const expectedFeePayer = v["expect-fee-payer"];
  const sender = v["expect-sender"];
  const recipient = v["expect-recipient"];
  const lamports = v["expect-lamports"];
  let expectedSolTransfer;
  const requireSender = v["require-ml-sender"];
  if (
    requireSender ||
    [sender, recipient, lamports].some((value) => value !== undefined)
  ) {
    valid(v.id === undefined && sender && recipient && lamports);
    expectedSolTransfer = { sender, recipient, lamports };
  }
  for (const pin of [expectedTransactionId, expectedFeePayer])
    if (pin !== undefined) valid(v.id === undefined && !!pin);
  const maxFeeLamports = v["max-fee-lamports"];
  let transferBudget;
  if (maxFeeLamports !== undefined) {
    valid(expectedFeePayer && expectedSolTransfer && !v["wire-only"]);
    valid(v.rpc || v.record || p[0]?.toLowerCase().endsWith(".json"));
    transferBudget = { expectedFeePayer, expectedSolTransfer, maxFeeLamports };
  }
  valid(
    v.id !== undefined
      ? p.length === 0 && !!v.id && !v.rpc && v.record === undefined
      : p.length === 1,
  );
  valid(v.record === undefined || (!!v.record && !v.rpc));
  valid(
    v["save-record"] === undefined || (!!v["save-record"] && (v.id || v.rpc)),
  );
  const transactionPin = v["transaction-sha256"];
  const recordPin = v["record-sha256"];
  if (
    v["require-evidence-pins"] ||
    maxVmComputeUnits !== undefined ||
    transactionPin !== undefined ||
    recordPin !== undefined
  ) {
    phase = "validate local evidence pins";
    const digest = /^[a-f0-9]{64}$/;
    valid(v.id === undefined && digest.test(transactionPin ?? ""));
    valid(v.record ? digest.test(recordPin ?? "") : recordPin === undefined);
    phase = "read input";
  }
  if (v["wire-only"])
    valid(
      p.length === 1 &&
        p[0].toLowerCase().endsWith(".json") &&
        !v.id &&
        !v.rpc &&
        !v.record &&
        !v.replay &&
        !v["require-replay"] &&
        !v["save-record"] &&
        !samples,
    );
  let wire, record, report;
  if (v.id) {
    phase = "read the finalized Edgenet transaction";
    ({ wire, record, report } = await lookupEdgenetExecution(v.id));
  } else if (p[0].toLowerCase().endsWith(".json")) {
    valid(v.record === undefined && !v.rpc);
    const bytes = read(p[0], 512 * 1024, transactionPin, "transaction");
    if (v["wire-only"])
      wire = signedBytesFromRecord(decodeRecordJson(bytes, { wireOnly: true }));
    else ({ wire, record } = parseReadinessRecord(bytes));
  } else {
    wire = read(p[0], 8192, transactionPin, "transaction");
    if (v.record)
      record = parseReadinessRecord(
        read(v.record, 512 * 1024, recordPin, "separate record"),
      ).record;
  }
  phase = expectedTransactionId
    ? "verify signed transaction bytes against the expected transaction ID"
    : "verify signed transaction bytes";
  if (expectedFeePayer) phase += " and check the expected fee payer";
  if (expectedSolTransfer) phase += " and check the expected SOL transfer";
  const {
    inspection: tx,
    solSenderScheme,
    signerPlan,
    policy,
    passesPolicy,
    issues,
  } = assessReadiness(wire, {
    minFreeBytes,
    requireMlDsa44: !!v["require-ml"],
    requireMlDsa44Payer: v["require-ml-payer"],
    ...(requireSender && { requireMlDsa44Sender: true }),
    ...(expectedTransactionId !== undefined ? { expectedTransactionId } : {}),
    ...(expectedFeePayer !== undefined ? { expectedFeePayer } : {}),
    ...(expectedSolTransfer ? { expectedSolTransfer } : {}),
    signerPlan: plan?.split(","),
  });
  // A stricter all-signer rule can replace the sender issue code. Gate
  // disclosures on the whole local verdict, but still verify supplied records.
  const senderBlocked = requireSender && !passesPolicy;
  const skipLookup = v.rpc && (requireSender || gateNetwork) && !passesPolicy;
  if (v.rpc) {
    phase = "read the finalized Edgenet transaction";
    if (transferBudget) phase += " and check the SOL fee ceiling";
    if (!skipLookup) {
      ({ report, record } = await fetchReadinessExecution(
        wire, transferBudget ? { transferBudget } : {},
      ));
    } else if (transferBudget) {
      // Reject malformed limits even when the remote check is skipped.
      amount(maxFeeLamports);
    }
  } else if (transferBudget) {
    phase = "replay the SOL transfer and check the fee ceiling";
    report = verifyReadinessTransferBudget(wire, record, transferBudget);
  } else if (!v.id && record !== undefined) {
    phase = "match the supplied execution record";
    report = verifyReadinessExecution(wire, record);
  }
  if (v["save-record"] && !skipLookup) {
    phase = "write a new record file";
    writeFileSync(v["save-record"], JSON.stringify(record, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
  }
  let vm, simulation;
  if (v.replay && !senderBlocked && !skipLookup) {
    phase =
      "run the local VM. Provide a supported transfer record and install litesvm@1.6.4 and @solana/kit@8.7.0";
    valid(report?.balanceReplayVerified);
    const { replayReadinessVm } = await import("./readiness-vm.mjs");
    vm = await replayReadinessVm(wire, record);
    if (maxVmComputeUnits !== undefined) {
      // Only the local runtime supplies this value. The RPC count can differ.
      vm.computeWithinLimit =
        BigInt(vm.vmComputeUnitsConsumed) <= BigInt(maxVmComputeUnits);
      if (!vm.computeWithinLimit) issues.push("vm-compute-limit-exceeded");
    }
  }
  // An allowed lookup can still return failed or reported-only execution.
  // Decide separately whether to disclose the transaction contents.
  const ready =
    passesPolicy &&
    (maxVmComputeUnits === undefined || vm?.computeWithinLimit === true) &&
    (!v["require-replay"] || !!report?.balanceReplayVerified) &&
    report?.execution !== "failed";
  if (samples && !senderBlocked && (!gateNetwork || ready)) {
    phase = "complete Edgenet simulation";
    simulation = await benchmarkEdgenet(wire, { samples });
  }
  const ok = ready && !simulation?.failed;
  const networkGate = gateNetwork
    ? {
        rpc: !v.rpc ? "not-requested" : skipLookup ? "skipped" : "completed",
        simulation: !samples ? "not-requested" : simulation ? "completed" : "skipped",
      }
    : undefined;
  // A sponsor may appear in multiple roles, including as a transfer sender.
  // Use the reconciled account indices in pinned reports. Keep the original
  // addresses in the SDK result and in explicitly saved RPC evidence.
  const {
    expectedFeePayer: payer,
    expectedSolTransfer: transfer,
    ...publicPolicy
  } = policy;
  if (transactionPin) publicPolicy.transactionPinned = true;
  if (recordPin) publicPolicy.recordPinned = true;
  if (maxVmComputeUnits !== undefined)
    publicPolicy.maxVmComputeUnits = maxVmComputeUnits;
  if (payer !== undefined) publicPolicy.feePayerMatched = true;
  if (transfer !== undefined) publicPolicy.solTransferMatched = true;
  let accounts;
  if (payer !== undefined || transfer !== undefined) {
    accounts = new Map(
      report?.accountDeltas.map(({ address, accountIndex }) => [
        address,
        `account[${accountIndex}]`,
      ]),
    );
  }
  console.log(
    JSON.stringify(
      {
        ok,
        format: tx.format,
        transactionId: tx.transactionId,
        signaturesVerified: tx.signaturesVerified,
        ...(tx.version === 1
          ? {
              signatureScope: "transaction-envelope",
              embeddedAuthorizationsChecked: false,
            }
          : {}),
        feePayerScheme: tx.feePayerScheme,
        solSenderScheme,
        mlDsa44: tx.mlDsa44,
        ed25519: tx.ed25519,
        wireBytes: tx.wireBytes,
        instructionCount: tx.instructionCount,
        lookupCount: tx.lookupCount,
        projection: tx.projection,
        projectionUnavailableReason: tx.projectionUnavailableReason,
        signerPlan,
        policy: publicPolicy,
        issues,
        networkGate,
        execution: report,
        vm,
        simulation,
      },
      accounts ? (_, value) => accounts.get(value) ?? value : null,
      2,
    ),
  );
  if (!ok) process.exitCode = 1;
}
if (process.argv.length === 3 && process.argv[2] === "--help")
  console.log(usage);
else
  run().catch(() => {
    console.error(
      "Could not " + phase + ". Run qavvi-readiness --help for usage.",
    );
    process.exitCode = 2;
  });
