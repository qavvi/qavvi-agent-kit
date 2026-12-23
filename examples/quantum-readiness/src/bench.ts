import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile, readFile, unlink, access } from "node:fs/promises";
import {
  getSignatureFromTransaction,
  getBase64EncodedWireTransaction,
  signature as asSignature,
  type Signature,
} from "@solana/kit";
import {
  getPassthroughInstruction,
  passthroughSigner,
  getAdvanceInstruction,
  sendAndConfirmV1,
  signV1Transaction,
  transactionSizeBytes,
  type RpcTransactionBase64,
} from "@quantum-ready/vector-kit";
import { builderAddress, client, commitment, rpc, devnet } from "./devnet";
import { target, payment, wallet } from "./vector-wallet";
import { eligible, readBoard, reportSignature } from "./bench-board";
import { runBatch } from "./bench-batch";
import { checkUnits } from "./bench-distribution";
import { verifyReceipt } from "./bench-receipt";
import type { Trial } from "./bench-local";

const dir = fileURLToPath(new URL("../.first-vector", import.meta.url));
const pending = dir + "/pending.json";
const text = (v: unknown) =>
  JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x), 2) +
  "\n";
const save = (file: string, data: unknown) =>
  writeFile(file, text(data), { mode: 0o600, flag: "wx" });
const recipient = target(builderAddress);

// Size the fee payer's v1 envelope only after measuring the selected signed
// instructions. The sealed transaction still needs an exact devnet replay.
export function transferLimit(units: number) {
  checkUnits(units);
  return Math.min(1_400_000, units + Math.ceil(units / 10));
}

export function checkSimulation(
  sim: { err: unknown; unitsConsumed?: bigint; innerInstructions?: unknown },
  trial: Trial,
  source: string,
) {
  assert.equal(sim.err, null, "Simulation failed");
  assert(
    Number.isSafeInteger(trial.units) &&
      trial.units > 0 &&
      Number(sim.unitsConsumed) === trial.units,
    "Local and devnet CU differ",
  );
  const groups = sim.innerInstructions as {
    index: number | bigint;
    instructions: {
      program: string;
      programId: string;
      parsed: {
        type: string;
        info: {
          lamports: number | bigint;
          source: string;
          destination: string;
        };
      };
    }[];
  }[];
  const ix = groups?.[0]?.instructions?.[0];
  assert(
    groups?.length === 1 &&
      Number(groups[0]?.index) === 2 &&
      groups[0]?.instructions.length === 1 &&
      ix?.programId === "11111111111111111111111111111111" &&
      ix.parsed?.type === "transfer" &&
      ix.parsed.info.source === source &&
      ix.parsed.info.destination === recipient &&
      Number(ix.parsed.info.lamports) === 1_000_000,
    "Unexpected simulation transfer",
  );
}

async function preview(best: Trial) {
  const payer = await client();
  const { ref } = await wallet();
  assert(
    best.instructions.length === 3 &&
      best.instructions[0]?.programAddress === ref.verifier,
  );
  assert.deepStrictEqual(
    best.instructions[1],
    getAdvanceInstruction(ref.programId, [ref], best.validUntil),
  );
  assert.deepStrictEqual(
    best.instructions[2],
    getPassthroughInstruction(
      ref.programId,
      [passthroughSigner(ref)],
      [payment(builderAddress, ref)],
    ),
  );
  const lifetime = (await rpc.getLatestBlockhash({ commitment }).send()).value;
  const computeUnitLimit = transferLimit(best.units);
  const tx = await signV1Transaction({
    feePayer: payer,
    instructions: best.instructions,
    lifetime,
    config: { computeUnitLimit },
  });
  assert(transactionSizeBytes(tx) === 1118, "Unexpected v1 size");
  const signature = getSignatureFromTransaction(tx);
  const wire = getBase64EncodedWireTransaction(tx);
  async function simulate() {
    const response = await rpc
      .simulateTransaction(wire, {
        encoding: "base64",
        sigVerify: true,
        commitment,
        innerInstructions: true,
      })
      .send();
    checkSimulation(response.value, best, ref.system);
    assert(
      response.context.slot + 30n < best.validUntil,
      "Vector authorization expiring",
    );
    const height = await rpc.getBlockHeight({ commitment }).send();
    assert(height + 20n < lifetime.lastValidBlockHeight, "Blockhash expiring");
    return response.context.slot;
  }
  const slot = await simulate();
  console.log(
    "Devnet confirmed simulation",
    best.units,
    "CU with limit",
    computeUnitLimit,
    "at slot",
    String(slot),
  );
  return { signature, wire, lifetime, simulate, tx, slot, computeUnitLimit };
}

async function finalized(signature: Signature, wire?: string) {
  assert.equal(await rpc.getGenesisHash().send(), devnet);
  for (let i = 0; i < 45; i++) {
    const raw = await rpc
      .getTransaction(signature, {
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
        commitment: "finalized",
      })
      .send();
    if (raw) {
      const receipt = await verifyReceipt(
        raw as RpcTransactionBase64,
        signature,
        wire,
      );
      return { receipt, raw };
    }
    await Bun.sleep(1500);
  }
  throw new Error(
    "Finalization pending. Check the recorded signature before any further sends.",
  );
}

export async function finish(
  result: Awaited<ReturnType<typeof runBatch>>,
  submit: boolean,
  improve = false,
) {
  const { best, stats } = result;
  assert(stats.min === best.units);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const checked = await preview(best);
  const board = await readBoard();
  const record = {
    stats,
    board,
    simulatedAt: checked.slot,
    units: best.units,
    computeUnitLimit: checked.computeUnitLimit,
    validUntil: best.validUntil,
  };
  await save(dir + "/run-" + checked.signature + ".json", record);
  console.log(
    "First",
    board.first.score,
    "Qavvi",
    board.self.score,
    "rank",
    board.self.rank,
  );
  if (!submit || !eligible(board, best.units, improve)) {
    console.log("Simulation only. No devnet transfer.");
    return;
  }
  // A local simulation cannot earn a score. Recheck the same signed bytes before a single send.
  const { signature, tx, wire } = checked;
  await checked.simulate();
  await save(pending, {
    signature,
    genesis: devnet,
    units: best.units,
    lastValidBlockHeight: checked.lifetime.lastValidBlockHeight,
  });
  console.log("Tracking devnet signature", signature);
  const returned = await sendAndConfirmV1(rpc, tx, {
    commitment,
    skipPreflight: false,
  });
  assert.equal(returned, signature);
  const { receipt, raw } = await finalized(signature, wire);
  const path = dir + "/" + signature;
  await save(path + ".json", {
    signature,
    genesis: devnet,
    receipt,
    record,
    raw,
  });
  console.log("Verified finalized payment", receipt);
  assert.equal(receipt.units, best.units);
  const judged = await reportSignature(signature);
  await save(path + ".passed.json", judged);
  await unlink(pending);
  for (let n = 0; n < 5; n++) {
    await Bun.sleep(1500);
    const updated = await readBoard();
    if (updated.self.score <= receipt.units) {
      console.log("Confirmed Challenge 2", updated);
      await save(path + ".board.json", updated);
      return;
    }
  }
  throw new Error("Judge passed but score update is pending");
}

// Nothing in this recovery path can sign or broadcast another transfer.
async function resume() {
  const saved = JSON.parse(await readFile(pending, "utf8"));
  assert(saved.genesis === devnet, "Unexpected pending network");
  const signature = asSignature(saved.signature);
  const { receipt, raw } = await finalized(signature);
  assert.equal(receipt.units, saved.units);
  const path = dir + "/" + signature;
  await save(path + ".recovered.json", {
    signature,
    genesis: devnet,
    receipt,
    raw,
  }).catch((err) => {
    if (err.code !== "EEXIST") throw err;
  });
  const board = await readBoard();
  if (board.self.score > receipt.units) {
    assert(
      eligible(board, receipt.units, true),
      "Wait for the judge cooldown before resuming",
    );
    await reportSignature(signature);
    const confirmed = await readBoard();
    assert(
      confirmed.self.score <= receipt.units,
      "Waiting for leaderboard refresh",
    );
    console.log("Score confirmed", confirmed.self);
  } else
    console.log(
      "Existing score already matches or beats this receipt",
      board.self,
    );
  await unlink(pending);
}

if (import.meta.main) {
  const [action, count = "256", threads = "1", ...extra] =
    process.argv.slice(2);
  if (action === "resume" && process.argv.length === 3) {
    await resume();
  } else if (action === "verify" && process.argv.length === 4) {
    const signature = asSignature(count);
    console.log((await finalized(signature)).receipt);
  } else {
    assert(
      ["run", "first", "improve"].includes(action ?? "") && extra.length === 0,
      "Use run, first, or improve followed by sample count and worker count, or verify plus a signature.",
    );
    await access(pending).then(
      () => {
        throw new Error(
          "Existing pending receipt. Check it before proceeding.",
        );
      },
      (err) => {
        if (err.code !== "ENOENT") throw err;
      },
    );
    const board = await readBoard();
    if (action !== "run" && board.self.rank === 1)
      console.log("Already first on Challenge 2");
    else
      await finish(
        await runBatch(
          Number(count),
          Number(threads),
          action === "first" ? board.first.score : 0,
          board.self.score,
        ),
        action !== "run",
        action === "improve",
      );
  }
}
