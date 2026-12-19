#!/usr/bin/env node
import { readFinalityJSON } from "../src/capsules/finality-files.js";
import { verifySettlementArchive } from "../src/capsules/finality-transaction.js";

const usage = `qavvi-verify-settlement --demo [--replay]
qavvi-verify-settlement --trust TRUST.json --expected EXPECTED.json --proof PROOF.json

Offline draft SIMD-0772 verification of a native SOL transfer.
Obtain expected transaction bytes, terms, network and replay key independently
of the proof. A replay operator attests execution. No wallet, RPC or credit.`;
async function run(args) {
  if (args.length === 1 && args[0] === "--help") return console.log(usage);
  const replay =
    args.length === 2 && args[0] === "--demo" && args[1] === "--replay";
  const demo = replay || (args.length === 1 && args[0] === "--demo");
  if (
    !demo &&
    (args.length !== 6 ||
      args[0] !== "--trust" ||
      args[2] !== "--expected" ||
      args[4] !== "--proof")
  )
    throw Error(usage);
  const read = (name, i, max) =>
    readFinalityJSON(
      demo
        ? new URL(
            "../examples/solana/settlement-demo/" + name + ".json",
            import.meta.url,
          )
        : args[i],
      max,
    );
  const trust = await read("trust", 1, 5 * 1024 * 1024);
  const expected = await read("expected", 3, 32768);
  const proof = await read("proof", 5);
  let result;
  try {
    result = await verifySettlementArchive({ trust, expected, proof });
  } catch {
    throw Error(
      "Settlement verification failed. Check block votes, transaction inclusion, replay key and transfer terms.",
    );
  }
  if (replay) {
    const { replayDemo } = await import("./settlement-demo.mjs");
    await replayDemo({ trust, expected, proof }, result);
  }
  const { sender, recipient, transactionId, ...amounts } = result.transfer;
  console.log(
    JSON.stringify(
      {
        source: demo ? "synthetic-block-litesvm-transfer" : "caller-supplied",
        ...result,
        transfer: amounts,
        ...(demo && { demoOnly: true, localVmReplayMatched: replay }),
        paymentCredited: false,
      },
      null,
      2,
    ),
  );
}
run(process.argv.slice(2)).catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
