// Optional local execution only. No network client, wallet or signing keys.
import { createRequire } from "node:module";
import bs58 from "bs58";
import { buildEdgenetTransfer } from "../src/capsules/edgenet.js";
import { inspectReadiness } from "../src/capsules/readiness-inspect.js";
import { verifyReadinessExecution } from "../src/capsules/readiness-execution.js";
import { createTransferMessage } from "../src/capsules/transfer.js";

const system = "11111111111111111111111111111111";
const unsupported =
  "Expected one ordinary signed SOL transfer with a matching successful record.";

function check(ok, message = unsupported) {
  if (!ok) throw Error(message);
}

function runtime() {
  const load = createRequire(import.meta.url);
  try {
    return { vm: load("litesvm"), kit: load("@solana/kit") };
  } catch {
    throw Error(
      "Install optional packages litesvm@1.6.4 and @solana/kit@8.7.0 for local execution.",
    );
  }
}

function prepare(input, record) {
  check(
    input instanceof Uint8Array &&
      ArrayBuffer.isView(input) &&
      input.buffer instanceof ArrayBuffer &&
      input.length > 0 &&
      input.length <= 8192,
  );
  const wire = Buffer.from(input);
  const tx = inspectReadiness(wire);
  const report = verifyReadinessExecution(wire, record);
  check(
    tx.version !== 1 &&
      report.verification === "system-transfers" &&
      report.transfers.length === 1 &&
      tx.signers.length === 1 &&
      !tx.lookupCount &&
      tx.accountKeys.length === 3,
  );
  // The verifier decodes these terms from signed bytes and reconciles the
  // snapshot. Never accept a separate claim about the amount or recipient.
  const transfer = report.transfers[0];
  const translated = tx.format === "v2";
  const message = createTransferMessage({
    ...transfer,
    recentBlockhash: tx.lifetime,
    format: translated ? "legacy" : tx.format,
  });
  if (translated) {
    // LiteSVM 1.6.4 does not execute typed v2 wires. Require this kit's
    // exact ML-DSA-44 System transfer, including the fixed resource limits.
    const original = buildEdgenetTransfer({
      ...transfer,
      blockhash: tx.lifetime,
    });
    check(
      tx.mlDsa44 === 1 && wire.subarray(0, tx.messageBytes).equals(original),
    );
  } else {
    check(wire.subarray(65).equals(message));
  }
  return {
    tx,
    report,
    transfer,
    translated,
    // This placeholder exists only in memory for the local, isolated VM.
    local: translated
      ? Buffer.concat([Buffer.of(1), Buffer.alloc(64), message])
      : wire,
  };
}

export async function replayReadinessVm(wire, record) {
  const { tx, report, transfer, translated, local } = prepare(wire, record);
  const {
    vm: { LiteSVM, FailedTransactionMetadata },
    kit,
  } = runtime();
  const decoded = kit.getTransactionDecoder().decode(local);
  check(
    Buffer.from(kit.getTransactionEncoder().encode(decoded)).equals(local),
    "The VM codec changed the transaction.",
  );
  const svm = new LiteSVM()
    .withBlockhashCheck(false)
    .withSigverify(!translated);
  const accounts = report.accountDeltas;
  // Seed only the payer and destination. Never replace any built-in account.
  for (const { address, preLamports } of accounts.slice(0, 2)) {
    check(
      svm.getAccount(address).exists === false,
      "Unsupported built-in account.",
    );
    if (preLamports !== "0")
      svm.setAccount({
        address,
        lamports: BigInt(preLamports),
        programAddress: system,
        executable: false,
        data: new Uint8Array(),
        space: 0n,
      });
  }
  const balances = () =>
    accounts.map(({ address }) => String(svm.getBalance(address) ?? 0n));
  const preBalances = balances();
  check(
    accounts.every((a, i) => a.preLamports === preBalances[i]),
    "LiteSVM starting balances differ.",
  );
  const result = svm.sendTransaction(decoded);
  check(
    !(result instanceof FailedTransactionMetadata),
    "LiteSVM rejected the transfer.",
  );
  if (!translated)
    check(
      bs58.encode(result.signature()) === tx.transactionId,
      "LiteSVM returned a different signature.",
    );
  const postBalances = balances();
  const deltas = postBalances.map((after, i) =>
    String(BigInt(after) - BigInt(preBalances[i])),
  );
  const fee = -BigInt(deltas[0]) - BigInt(transfer.lamports);
  check(
    fee === BigInt(report.feeLamports) &&
      accounts.every(
        (a, i) =>
          a.postLamports === postBalances[i] && a.deltaLamports === deltas[i],
      ),
    "LiteSVM balance changes differ from the record.",
  );
  const measured = result.computeUnitsConsumed();
  check(
    typeof measured === "bigint" &&
      measured >= 0n &&
      measured <= 0xffff_ffff_ffff_ffffn,
    "Missing or invalid LiteSVM compute measurement.",
  );
  const limitations = [
    "The VM uses supplied starting balances and assumes ordinary System accounts with empty data.",
    "The original blockhash is retained without checking freshness. No historical ledger state or finality is verified.",
  ];
  if (translated)
    limitations.push(
      "The SDK verifies the original ML-DSA-44 signature. LiteSVM executes a local legacy reconstruction with the same accounts, amount and blockhash. VM signature checks are disabled for this reconstruction and v2 resource settings are omitted.",
    );
  return {
    method: translated ? "translated-v2-to-legacy" : "original",
    format: tx.format,
    transactionId: tx.transactionId,
    payer: transfer.sender,
    recipient: transfer.recipient,
    lamports: transfer.lamports,
    feeLamports: String(fee),
    preBalances,
    postBalances,
    deltas,
    vmComputeUnitsConsumed: String(measured),
    originalSignaturesVerified: true,
    vmSignatureVerification: !translated,
    vmBlockhashCheck: false,
    balancesMatch: true,
    limitations,
  };
}
