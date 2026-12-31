#!/usr/bin/env node
// No signing or submission. Keep expected terms separate from RPC output.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { edgenetGenesis } from "../../src/capsules/edgenet.js";
import { edgenetReadRpc } from "../../src/capsules/devnet-rpc.js";
import {
  decodeRecordJson,
  executionRecord,
  ownField,
} from "../../src/capsules/readiness-archive.js";
import {
  inspectEdgenetSwapSettlement,
  verifyEdgenetSwapPair,
} from "../../src/capsules/edgenet-swap.js";
import { TOKEN_PROGRAM_ID } from "../../src/capsules/token.js";
import { buildSetup, trade } from "./edgenet-swap-setup.mjs";

const sponsor = "F7eu6FkHETyuhXJLRGnVPrrZh4K9jQpbLoK81JE7SXuZ";
const setupId =
  "3QjU8gTquktcetmDstkDtvkxtVjgMuGKdECFYUudUnV1sFHNyWNr4N5RnZLyVpPaJS2FeJXBZp1dFxwTw5oFmkx9";
const transactionId =
  "9ef57c1fbf749e065396b1ec809c642328590f18cc1a8a0d22f15a72d241f0f7";
const terms = Object.freeze({
  buyer: "5tD4ufoEUKbFdieBC2Hjz8VfPqKqHjGXBw41zeCKPK5r",
  seller: "9wE99nESqCk2wpE2aCBnE6HFxWRYeTb8iQFVcxpCrgvs",
  mint: "GnVYDnjQnAadfgaqvmgpuELuvuywdhMsnv2E1DtsTUs5",
  blockhash: "38cnrd73D8yHNKkMUswJ92NyrMdFNGSCYqCkngUFCuaQ",
  ...trade,
});

function verifySetup(input) {
  const record = executionRecord(input, { transactionId: setupId });
  assert.equal(record.slot, 607903);
  assert.equal(record.transactionIndex, 0);
  assert.equal(record.version, "legacy");
  const wire = Buffer.from(record.transaction[0], "base64");
  assert.deepEqual(record.transaction, [wire.toString("base64"), "base64"]);
  assert.equal(wire[0], 2);
  const first = wire.subarray(1, 65),
    second = wire.subarray(65, 129);
  const message = wire.subarray(129);
  const blockhash = bs58.encode(message.subarray(4 + 9 * 32, 4 + 10 * 32));
  assert.equal(bs58.encode(first), setupId);
  assert.deepEqual(message, buildSetup({ sponsor, ...terms }, blockhash));
  for (const [signature, key] of [
    [first, sponsor],
    [second, terms.mint],
  ])
    assert.ok(
      ed25519.verify(signature, message, bs58.decode(key), { zip215: false }),
    );
  const { meta } = record;
  assert.equal(meta.err, null);
  assert.deepEqual(meta.status, { Ok: null });
  assert.equal(meta.fee, 10000);
  assert.equal(meta.computeUnitsConsumed, 28275);
  assert.equal(meta.returnData ?? null, null);
  assert.deepEqual(meta.rewards ?? [], []);
  assert.deepEqual(meta.innerInstructions ?? [], []);
  if (meta.loadedAddresses != null)
    assert.deepEqual(meta.loadedAddresses, { writable: [], readonly: [] });
  assert.deepEqual(
    meta.preBalances,
    [10000000, 0, 0, 0, 0, 0, 1, 1141440, 744887040],
  );
  assert.deepEqual(
    meta.postBalances,
    [
      1449840, 1461600, 2000000, 1000000, 2039280, 2039280, 1, 1141440,
      744887040,
    ],
  );
  assert.deepEqual(meta.preTokenBalances, []);
  assert.ok(Array.isArray(meta.postTokenBalances));
  assert.equal(meta.postTokenBalances.length, 2);
  for (const [index, owner, amount] of [
    [4, terms.seller, "1000000"],
    [5, terms.buyer, "0"],
  ]) {
    const row = meta.postTokenBalances.find((r) => ownField(r, "accountIndex") === index);
    const raw = ownField(row, "uiTokenAmount");
    assert.equal(ownField(row, "mint"), terms.mint);
    assert.equal(ownField(row, "owner"), owner);
    assert.equal(ownField(row, "programId"), TOKEN_PROGRAM_ID);
    assert.equal(ownField(raw, "decimals"), 6);
    assert.equal(ownField(raw, "amount"), amount);
  }
}

async function readFinalized(id) {
  const record = await edgenetReadRpc(fetch, "getTransaction", [
    id,
    { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 2 },
  ]);
  if (record === null)
    throw Object.assign(Error("Finalized transaction unavailable."), {
      code: "QAVVI_NOT_FINALIZED",
    });
  return record;
}

async function verify(live) {
  const proof = decodeRecordJson(
    readFileSync(new URL("./edgenet-ml-dsa-swap.json", import.meta.url)),
  );
  assert.equal(proof.network, "edgenet");
  assert.equal(proof.genesisHash, edgenetGenesis);
  assert.equal(proof.sponsor, sponsor);
  assert.equal(proof.setupId, setupId);
  assert.equal(proof.transactionId, transactionId);
  assert.deepEqual(proof.terms, terms);
  verifySetup(proof.setup);
  const wire = Buffer.from(proof.record.transaction[0], "base64");
  const expected = { wire, transactionId, terms };
  const snapshot = inspectEdgenetSwapSettlement(proof.record, expected);
  assert.equal(snapshot.slot, 607920);
  assert.equal(ownField(proof.record, "transactionIndex"), 0);
  assert.equal(ownField(proof.record.meta, "computeUnitsConsumed"), 255);
  assert.deepEqual(ownField(proof.record.meta, "status"), { Ok: null });
  assert.equal(snapshot.buyerDebitLamports, 1010000);
  assert.equal(snapshot.buyerTokenCredit, "1000000");
  assert.deepEqual(
    proof.record.meta.preBalances,
    [2000000, 1000000, 2039280, 2039280, 1461600, 1, 1141440],
  );
  for (const row of proof.record.meta.preTokenBalances)
    assert.equal(row.uiTokenAmount.amount, row.accountIndex === 2 ? "1000000" : "0");
  if (live) {
    assert.equal(await edgenetReadRpc(fetch, "getGenesisHash", []), edgenetGenesis);
    const record = await readFinalized(transactionId);
    verifyEdgenetSwapPair(proof.record, record, expected);
    assert.deepEqual(ownField(record.meta, "status"), { Ok: null });
    const setup = await readFinalized(setupId);
    verifySetup(setup);
    assert.deepEqual(setup.transaction, proof.setup.transaction);
  }
  console.log(
    JSON.stringify(
      {
        network: "edgenet",
        genesisHash: edgenetGenesis,
        verification: live ? "finalized-rpc" : "offline-snapshot",
        setup: {
          slot: proof.setup.slot,
          scheme: "Ed25519",
          signatures: 2,
          feeLamports: proof.setup.meta.fee,
          transactionId: setupId,
        },
        swap: { ...snapshot, finalized: live, signatures: 2 },
        hardwareVerified: false,
      },
      null,
      2,
    ),
  );
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && args[0] !== "--settlement")) {
  console.error("Usage: qavvi-verify-edgenet-swap [--settlement]");
  process.exitCode = 2;
} else {
  try {
    await verify(args.length === 1);
  } catch (error) {
    console.error(
      error.code === "QAVVI_NOT_FINALIZED"
        ? "Finalized Edgenet swap unavailable."
        : "Edgenet swap verification failed.",
    );
    process.exitCode = 1;
  }
}
