// Optional independent execution of the fixed synthetic example only.
// This VM has no state from any live ledger.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import bs58 from "bs58";
import { verifyFinalizedTransfer } from "../src/capsules/finality-transaction.js";

export function demoRuntime(load = createRequire(import.meta.url)) {
  let runtime, kit;
  try {
    runtime = load("litesvm");
    kit = load("@solana/kit");
  } catch {
    throw Error(
      "Install optional packages litesvm@1.6.4 and @solana/kit@8.7.0 for local demo execution.",
    );
  }
  const { LiteSVM, FailedTransactionMetadata } = runtime;
  const { getTransactionDecoder, getTransactionEncoder } = kit;
  const svm = new LiteSVM();
  svm.warpToSlot(1250n);
  const lamports = "10000000";
  function execute(wire, intent, locator) {
    const tx = getTransactionDecoder().decode(wire);
    assert.deepEqual(Buffer.from(getTransactionEncoder().encode(tx)), wire);
    const accounts = [
      intent.sender,
      intent.recipient,
      "11111111111111111111111111111111",
    ];
    const balances = () =>
      accounts.map((address) => String(svm.getBalance(address) ?? 0n));
    assert(
      !(
        svm.airdrop(intent.sender, 2_000_000_000n) instanceof
        FailedTransactionMetadata
      ),
    );
    const preBalances = balances();
    const metadata = svm.sendTransaction(tx);
    assert(
      !(metadata instanceof FailedTransactionMetadata),
      "LiteSVM rejected the transfer.",
    );
    assert.equal(bs58.encode(metadata.signature()), intent.transactionId);
    const postBalances = balances();
    // This fixture executes one ordinary one-signer transfer at the default fee.
    assert.deepEqual(preBalances, ["2000000000", "0", "1"]);
    assert.deepEqual(postBalances, ["1989995000", lamports, "1"]);
    return {
      ...locator,
      wire,
      retained: true,
      err: null,
      feeLamports: "5000",
      preBalances,
      postBalances,
    };
  }

  return { svm, execute };
}
export async function replayDemo({ trust, expected, proof }, verified) {
  const { execute } = demoRuntime();
  const wire = Buffer.from(expected.wire, "base64");
  const execution = execute(wire, expected.intent, verified.location);
  const independent = await verifyFinalizedTransfer({
    trust,
    target: expected.target,
    wire,
    intent: expected.intent,
    inclusion: proof.inclusion,
    bundle: proof.bundle,
    replay: () => execution,
  });
  assert.deepEqual(independent.transfer, verified.transfer);
  assert.deepEqual({ ...proof.receipt.execution, wire }, execution);
}
