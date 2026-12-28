import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import bs58 from "bs58";
import {
  capturePublicPaymentRecord,
  replayPublicPaymentRecord,
} from "qavvi-agent-kit/solana/public-payment";
import audit from "../examples/solana/public-payment/audit.json" with { type: "json" };
import saved from "../examples/solana/public-payment/transaction.json" with { type: "json" };

const { signature, slot, transactionIndex, blockhash } = audit;
const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const capture = () => capturePublicPaymentRecord({ signature });

const finalized = { commitment: "finalized", maxSupportedTransactionVersion: 0 };
const reads = [
  ["getGenesisHash", []],
  ["getTransaction", [signature, { ...finalized, encoding: "base64" }]],
  [
    "getSignatureStatuses",
    [
      [signature],
      {
        searchTransactionHistory: true,
        commitment: "finalized",
        minContextSlot: slot,
      },
    ],
  ],
  [
    "getBlock",
    [slot, { ...finalized, transactionDetails: "signatures", rewards: false }],
  ],
];

// Use the archived transfer and audit position. Simulate the status and
// surrounding block entries, including one after the observed payment.
function fixture(t, edit = (_, text) => text) {
  const tx = structuredClone(saved);
  const status = {
    slot,
    err: null,
    confirmations: null,
    confirmationStatus: "finalized",
    status: { Ok: null },
  };
  const statuses = { context: { slot: slot + 10 }, value: [status] };
  const signatures = Array.from({ length: transactionIndex + 2 }, (_, i) =>
    i === transactionIndex ? signature : bs58.encode(Buffer.alloc(64, i + 1)),
  );
  const block = { blockhash, signatures };
  const replies = {
    getGenesisHash: genesisHash,
    getTransaction: tx,
    getSignatureStatuses: statuses,
    getBlock: block,
  };
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { method, params, id, ...envelope } = JSON.parse(init.body);
    calls.push([method, params]);
    assert.deepEqual(envelope, { jsonrpc: "2.0" });
    assert.ok(id);
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.ok(init.signal instanceof AbortSignal);
    const text = JSON.stringify({ jsonrpc: "2.0", id, result: replies[method] });
    return new Response(edit(method, text));
  });
  return { calls, replies, tx, statuses, status, block };
}

test("capture keeps only verified fields and derives a missing index from the whole block", async (t) => {
  const { calls, tx, statuses, status, block } = fixture(t);
  delete tx.transactionIndex;
  for (const result of [tx, statuses, status, block]) {
    result.signature = result.transactionId = signature;
    result.provider = "https://example.invalid/private";
  }
  tx.meta.logMessages.push("Untrusted provider text");
  statuses.context.apiVersion = "mock";
  block.authorizesCredit = true;
  const { err, fee, preBalances, postBalances } = saved.meta;
  assert.deepEqual(await capture(), {
    version: "qavvi-public-payment-record-v1",
    genesisHash,
    transaction: {
      version: 0,
      slot,
      transactionIndex,
      transaction: saved.transaction,
      meta: { err, fee, preBalances, postBalances },
    },
    status: {
      context: { slot: slot + 10 },
      value: [
        { slot, err: null, confirmations: null, confirmationStatus: "finalized" },
      ],
    },
    block: { slot, blockhash, signatures: block.signatures },
  });
  assert.deepEqual(calls, reads);
});

test("offline replay pins the captured bytes and cannot authorize signing or credit", async (t) => {
  const { calls, block } = fixture(t);
  const captured = await capture();
  assert.deepEqual(calls.splice(0), reads);
  const record = Buffer.from(JSON.stringify(captured, null, 2) + "\n");
  const expectedSha256 = sha256(record);
  const options = { expectedSignature: signature, record, expectedSha256 };
  const result = replayPublicPaymentRecord(options);
  assert.deepEqual(result, {
    scope: "archived-public-transfer",
    network: "mainnet-beta",
    signature,
    sender: "8hJ6azPbFzGdEbpD7XHbNQY43RpjpeD9YNhAWUDzq6Hk",
    recipient: "BWMTmWHVGxxau8eZvLwAHQBEUYR3t2Dt3BxX6EeEtWUQ",
    lamports: "47729801",
    feeLamports: 5000,
    slot,
    transactionIndex,
    blockhash,
    statusContextSlot: slot + 10,
    preBalances: saved.meta.preBalances,
    postBalances: saved.meta.postBalances,
    recordSha256: expectedSha256,
    digestChecked: true,
    messageSha256:
      "92d1671991b28d941a640878d7baa0d6ca1e8d8f79ae17946aa3019b7c5134bf",
    blockSignaturesSha256: sha256(JSON.stringify(block.signatures)),
    walletSignature: "Ed25519",
    finalitySource: "archived-solana-rpc",
    consensusVerified: false,
    hardwareVerified: false,
    preSigningReviewVerified: false,
    authorizesSigning: false,
    authorizesCredit: false,
  });
  for (const value of [result, result.preBalances, result.postBalances])
    assert.ok(Object.isFrozen(value));

  const compact = Buffer.from(JSON.stringify(captured));
  assert.throws(() => replayPublicPaymentRecord({ ...options, record: compact }));
  assert.deepEqual(
    replayPublicPaymentRecord({ expectedSignature: signature, record: compact }),
    { ...result, recordSha256: sha256(compact), digestChecked: false },
  );
  assert.deepEqual(calls, []);
});

test("invalid signatures and caller-provided endpoints never reach the RPC", async (t) => {
  const { calls } = fixture(t);
  await assert.rejects(capturePublicPaymentRecord({ signature: "invalid" }));
  await assert.rejects(
    capturePublicPaymentRecord({ signature, rpc: "https://example.invalid" }),
  );
  assert.deepEqual(calls, []);
});

test("capture stops at the first inconsistent provider observation", async (t) => {
  const { replies, tx, statuses, status, block, calls } = fixture(t);
  async function rejectAt(count, error) {
    await assert.rejects(capture(), error);
    assert.deepEqual(calls.splice(0), reads.slice(0, count));
  }

  replies.getGenesisHash = blockhash;
  await rejectAt(1, /network/);
  replies.getGenesisHash = genesisHash;
  replies.getTransaction = null;
  await rejectAt(2, { code: "QAVVI_NOT_FINALIZED" });
  replies.getTransaction = tx;
  const wire = Buffer.from(saved.transaction[0], "base64");
  wire[65 + 101] ^= 1; // Change the recent blockhash, leaving the amount intact.
  tx.transaction[0] = wire.toString("base64");
  await rejectAt(2, /payer signature/);
  tx.transaction[0] = saved.transaction[0];
  tx.meta.postBalances[1]++;
  await rejectAt(2, /Balance changes/);
  tx.meta.postBalances[1]--;
  // Check side effects before stripping metadata from the captured record.
  tx.meta.innerInstructions.push({ index: 0 });
  await rejectAt(2, /finalized Solana RPC record/);
  tx.meta.innerInstructions.pop();

  statuses.context.slot = slot - 1;
  await rejectAt(3, /successful finalized/);
  statuses.context.slot = slot;
  status.confirmationStatus = "confirmed";
  await rejectAt(3, /successful finalized/);
  status.confirmationStatus = "finalized";
  block.slot = slot + 1;
  await rejectAt(4, /position/);
  block.slot = slot;
  block.signatures.push(signature);
  await rejectAt(4, /position/);
  block.signatures.pop();
  tx.transactionIndex++;
  await rejectAt(4, /position/);
});

test("capture checks optional transaction labels before discarding them", async (t) => {
  const { tx, statuses, status, block, calls } = fixture(t);
  for (const [result, count] of [
    [tx, 2],
    [statuses, 3],
    [status, 3],
    [block, 4],
  ]) {
    for (const key of ["signature", "transactionId"]) {
      result[key] = block.signatures[0];
      await assert.rejects(capture(), /Transaction ID label mismatch/);
      assert.deepEqual(calls.splice(0), reads.slice(0, count));
      delete result[key];
    }
  }
});

for (const [i, [target]] of reads.entries()) {
  test("capture rejects duplicate or oversized " + target + " responses without retry", async (t) => {
    const limit = target === "getBlock" ? 4 * 1024 * 1024 : 32 * 1024;
    let change;
    const { calls } = fixture(t, (method, text) =>
      method === target ? change(text) : text,
    );
    for (change of [
      (text) => text.replace('"result":', '"r\\u0065sult":null,$&'),
      (text) => text.padEnd(limit + 1),
    ]) {
      await assert.rejects(capture(), /Could not verify the Solana RPC record/);
      assert.deepEqual(calls.splice(0), reads.slice(0, i + 1));
    }
  });
}
