// Public verifier. Does not load a signer. The chain state comes from the devnet RPC.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import {
  getPublicKeyFromAddress,
  getTransactionDecoder,
  signature,
  verifySignature,
  type Instruction,
} from "@solana/kit";
import {
  landedTransactionFromRpc,
  lamportDelta,
  type LandedInstruction,
  type RpcTransactionBase64,
} from "@quantum-ready/vector-kit";
import { builderAddress, devnet, rpc } from "../devnet";
import { amount, label, prepare, program, recipient } from "./vault";
import { checkProgram, refused } from "./simulations";

function exact(actual: LandedInstruction, expected: Instruction) {
  assert.equal(actual.programId, expected.programAddress);
  assert.deepEqual(
    actual.accounts,
    expected.accounts!.map((a) => a.address),
  );
  assert(
    Buffer.from(actual.data).equals(Buffer.from(expected.data!)),
    "Unexpected vault instruction",
  );
}

export async function verifyPayment(raw: RpcTransactionBase64, id: string) {
  assert(raw.meta && raw.meta.err === null && raw.transaction.length === 2);
  const tx = landedTransactionFromRpc(raw);
  assert.equal(raw.meta.preBalances.length, tx.accountKeys.length);
  assert.equal(raw.meta.postBalances.length, tx.accountKeys.length);
  assert.equal(tx.accountKeys.length, 5);
  assert.equal(new Set(tx.accountKeys.map((k) => k.address)).size, 5);
  assert.equal(tx.version, 1);
  assert.equal(tx.feePayer, builderAddress);
  assert.deepEqual(tx.signatures, [id]);
  assert.equal(tx.err, null);
  const bytes = Buffer.from(raw.transaction[0]!, "base64");
  assert.equal(raw.transaction[1], "base64");
  assert(
    bytes.length <= 4096 && bytes.toString("base64") === raw.transaction[0],
  );
  const signed = getTransactionDecoder().decode(bytes);
  assert(
    await verifySignature(
      await getPublicKeyFromAddress(builderAddress),
      signed.signatures[builderAddress]!,
      signed.messageBytes,
    ),
    "Invalid fee-payer signature",
  );
  assert.equal(tx.instructions.length, 2);
  const [open, spend] = tx.instructions;
  assert(open && spend && open.data.length === 57 && spend.data.length === 857);
  const plan = await prepare(program, open.data.slice(8, 49));
  exact(open, plan.open);
  const writable = tx.accountKeys
    .filter((k) => k.writable)
    .map((k) => k.address);
  assert.deepEqual(
    new Set(writable),
    new Set([builderAddress, plan.vault, recipient]),
  );
  const payout = plan.spend(spend.data.slice(8));
  exact(spend, payout);
  assert.equal(lamportDelta(tx, recipient), amount);
  const balances = tx.balances[plan.vault];
  assert(balances && balances.pre === 0n && balances.post > 0n);
  assert.equal(
    lamportDelta(tx, builderAddress),
    -(amount + balances.post + tx.fee),
  );
  return { plan, payout, tx, retained: balances.post };
}

// The recipient and signature are pinned by the signed bytes. Balances and account
// state are observations from the named RPC and do not constitute a consensus proof.
export async function readback(id: string, save = false) {
  await checkProgram();
  const txid = signature(id);
  const fetchTx = () =>
    rpc
      .getTransaction(txid, {
        commitment: "finalized",
        encoding: "base64",
        maxSupportedTransactionVersion: 1,
      })
      .send();
  let raw = await fetchTx();
  for (let i = 0; !raw && i < 16; i++) {
    await Bun.sleep(1800);
    raw = await fetchTx();
  }
  assert(
    raw,
    "Finalized transaction unavailable. Use verify.ts later. Do not resend.",
  );
  const { tx, plan, payout, retained } = await verifyPayment(raw, id);
  const account = await rpc
    .getAccountInfo(plan.vault, {
      commitment: "finalized",
      minContextSlot: raw.slot,
      encoding: "base64",
    })
    .send();
  assert(
    account.value &&
      account.value.owner === program &&
      !account.value.executable,
  );
  assert.equal(account.value.data[0], plan.tombstone.toString("base64"));
  assert(account.value.lamports >= retained);
  const postSpendSimulations = {
    duplicate: await refused([payout], 0, 6001),
    afterTopUp: await refused([plan.topUp, payout], 1, 6001),
    reopen: await refused([plan.open], 0, 6002),
  };
  const report = {
    genesis: devnet,
    program,
    vault: plan.vault,
    recipient,
    amountLamports: amount,
    signature: id,
    slot: tx.slot,
    rentRetainedLamports: retained,
    unitsConsumed: tx.unitsConsumed,
    winternitzVerified: true,
    feePayerScheme: "Ed25519",
    rpcCommitment: "finalized",
    spentStateSlot: account.context.slot,
    postSpendSimulations,
    consensusVerified: false,
  };
  if (save) {
    mkdirSync("evidence/rpc", { recursive: true });
    for (const [name, data] of [
      ["rpc/" + label, raw],
      [label + "-checks", report],
    ] as const) {
      writeFileSync(
        "evidence/" + name + ".json",
        JSON.stringify(
          data,
          (_, v) => (typeof v === "bigint" ? String(v) : v),
          2,
        ) + "\n",
        { flag: "wx" },
      );
    }
  }
  return report;
}

if (import.meta.main) {
  const [target, id, ...extra] = process.argv.slice(2);
  assert(
    target === program && !extra.length,
    "Usage: bun src/one-time/verify.ts PROGRAM_ID [TRANSACTION_SIGNATURE]",
  );
  const expected =
    id ??
    JSON.parse(readFileSync("evidence/" + label + ".signed.json", "utf8"))
      .signature;
  console.log(await readback(expected));
}
