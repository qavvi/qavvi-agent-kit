import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  edgenetGenesis,
  inspectEdgenetTransfer,
} from "../src/capsules/edgenet.js";
import { verifyBenchmark } from "../examples/solana/benchmark-verify-core.mjs";
import { runBenchmark } from "../examples/solana/benchmark-run.mjs";

function fixture(t, mode = "ok") {
  const dir = mkdtempSync(join(tmpdir(), "qavvi-benchmark-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "run.json");
  const read = () => JSON.parse(readFileSync(path, "utf8"));
  const args = ["--send-on-edgenet", "--pairs", "2", "--out", path];
  const calls = [],
    balances = new Map();
  let record,
    id,
    slot = 200,
    polls = 0;
  const reply = (method, params) => {
    calls.push(method);
    const value = (value) => ({ context: { slot }, value });
    switch (method) {
      case "getGenesisHash":
        return mode === "reset" ? "unknown" : edgenetGenesis;
      case "getVersion":
        return { "solana-core": "test", "feature-set": 1 };
      case "getMinimumBalanceForRentExemption":
        return 890880;
      case "getMultipleAccounts":
        return value([null, null, null]);
      case "requestAirdrop":
        assert.equal(params[1], 6_025_000);
        balances.set(params[0], params[1]);
        return bs58.encode(new Uint8Array(64).fill(2));
      case "getBalance":
        return value(balances.get(params[0]));
      case "getLatestBlockhash":
        return value({
          blockhash: bs58.encode(new Uint8Array(32).fill(++slot)),
        });
      case "getFeeForMessage":
        return value(5000);
      case "simulateTransaction": {
        assert.equal(params[1].sigVerify, true);
        const native = Buffer.from(params[0], "base64")[0] === 130;
        const unitsConsumed =
          native && mode === "simulation-limit" ? 20_001 : 150;
        return value({ err: null, unitsConsumed });
      }
      case "sendTransaction": {
        assert.equal(params[1].maxRetries, 0);
        assert.equal(params[1].skipPreflight, false);
        const wire = Buffer.from(params[0], "base64");
        const native = wire[0] === 130;
        let sender, recipient, lamports;
        if (native) {
          const tx = inspectEdgenetTransfer(wire);
          ({ sender, recipient } = tx);
          lamports = Number(tx.lamports);
          id = tx.transactionId;
        } else {
          const sig = wire.subarray(1, 65);
          const message = wire.subarray(65);
          const key = message.subarray(4, 36);
          assert.ok(ed25519.verify(sig, message, key));
          id = bs58.encode(sig);
          sender = bs58.encode(key);
          recipient = bs58.encode(message.subarray(36, 68));
          lamports = Number(message.readBigUInt64LE(142));
        }
        const journal = read();
        const attempt = journal.attempts.at(-1);
        assert.equal((attempt ?? journal.funding).transactionId, id);
        if (attempt && mode === "network")
          throw Error("unsafe provider message");
        const preBalances = [
          balances.get(sender),
          balances.get(recipient) ?? 0,
          1,
        ];
        const postBalances = [
          preBalances[0] - lamports - 5000,
          preBalances[1] + lamports,
          1,
        ];
        balances.set(sender, postBalances[0]);
        balances.set(recipient, postBalances[1]);
        record = {
          transaction: [params[0], "base64"],
          version: native ? 2 : "legacy",
          slot,
          meta: {
            fee: 5000,
            err: null,
            status: { Ok: null },
            loadedAddresses: { readonly: [], writable: [] },
            innerInstructions: null,
            preTokenBalances: [],
            postTokenBalances: [],
            rewards: [],
            preBalances,
            postBalances,
            computeUnitsConsumed:
              native && mode === "record-limit" ? 20_001 : 150,
          },
        };
        polls = 0;
        return id;
      }
      case "getSignatureStatuses":
        assert.equal(params[0][0], id);
        if (slot % 2 === 0 && polls++ === 0) return value([null]);
        if (slot % 2 === 0 && polls === 2)
          return value([{ slot, err: null, confirmationStatus: "confirmed" }]);
        return value([{ slot, err: null, confirmationStatus: "finalized" }]);
      case "getTransaction":
        assert.equal(params[0], id);
        assert.equal(params[1].commitment, "finalized");
        return record;
      default:
        throw Error("Unexpected RPC");
    }
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://edgenet.solana.com");
    const { method, params, jsonrpc, id } = JSON.parse(init.body);
    return Response.json({ jsonrpc, id, result: reply(method, params) });
  });
  return { read, args, calls };
}

test("benchmark submits exactly once per leg, alternates order and preserves skipped stages", async (t) => {
  const { read, args, calls } = fixture(t);
  const report = await runBenchmark(args);
  assert.deepEqual(read(), report);
  const checked = await verifyBenchmark(read());
  assert.equal(checked.verifiedTransfers, 4);
  assert.equal(checked.summary.completePairs, 2);
  assert.equal(calls.filter((x) => x === "requestAirdrop").length, 1);
  assert.equal(calls.filter((x) => x === "sendTransaction").length, 5);
  assert.deepEqual(
    report.attempts.map((row) => row.scheme),
    ["ed25519", "mlDsa44", "mlDsa44", "ed25519"],
  );
  assert.equal(
    new Set(report.attempts.map((row) => row.transactionId)).size,
    4,
  );
  for (const row of report.attempts) {
    assert.equal(row.status, "finalized");
    assert.equal(row.error, null);
    assert.equal(row.wireBytes, row.scheme === "ed25519" ? 215 : 3898);
    assert.equal(row.base64Bytes, row.wireBase64.length);
    assert.ok(row.signMs > 0 && row.verifyMs > 0);
    assert.ok(
      row.acceptMs <= row.processedMs && row.confirmedMs <= row.finalizedMs,
    );
    assert.equal(row.processedMs, row.confirmedMs);
    assert.equal(
      row.firstStatus,
      row.slot % 2 === 0 ? "confirmed" : "finalized",
    );
    assert.equal(row.observations.at(-1).ms, row.finalizedMs);
  }
  assert.doesNotMatch(JSON.stringify(report), /secretKey|privateKey/);
});

for (const [mode, sent] of [
  ["simulation-limit", false],
  ["record-limit", true],
]) {
  test(`benchmark stops on a conflicting native compute count (${mode})`, async (t) => {
    const { read, args, calls } = fixture(t, mode);
    await assert.rejects(runBenchmark(args), /compute/i);
    const report = read();
    assert.equal(report.attempts.length, 2);
    const [legacy, native] = report.attempts;
    assert.equal(legacy.status, "finalized");
    assert.equal(native.scheme, "mlDsa44");
    assert.equal(native.status, "failed");
    assert.equal(native.record, null);
    assert.equal(native.computeUnitsConsumed, null);
    assert.equal(native.sentAt !== null, sent);
    assert.ok(native.transactionId && native.wireBase64);
    assert.match(native.error, /compute/i);
    // Funding and the first legacy payment precede the native attempt.
    assert.equal(
      calls.filter((m) => m === "sendTransaction").length,
      sent ? 3 : 2,
    );
    assert.equal((await verifyBenchmark(report)).verifiedTransfers, 1);
  });
}

test("rejects invalid parameters and a changed genesis before any faucet request", async (t) => {
  const { args, calls } = fixture(t, "reset");
  await assert.rejects(runBenchmark(args.slice(1)));
  await assert.rejects(runBenchmark(args.with(2, "33")));
  await assert.rejects(
    runBenchmark([...args, "--rpc", "https://invalid.example"]),
  );
  assert.deepEqual(calls, []);
  await assert.rejects(runBenchmark(args), /Wrong network/);
  await assert.rejects(runBenchmark(args), /EEXIST/);
  assert.deepEqual(calls, ["getGenesisHash"]);
});

test("an ambiguous send preserves the wire and ID, suppresses unsafe provider messages and stops", async (t) => {
  const { args, calls, read } = fixture(t, "network");
  await assert.rejects(runBenchmark(args));
  const report = read();
  assert.equal(calls.filter((x) => x === "sendTransaction").length, 2);
  assert.equal(report.attempts.length, 1);
  const [row] = report.attempts;
  assert.equal(row.status, "failed");
  assert.ok(row.sentAt && row.transactionId && row.wireBase64);
  assert.equal(row.acceptMs, null);
  const checked = await verifyBenchmark(read());
  assert.equal(checked.failedAttempts, 1);
  assert.equal(checked.verifiedTransfers, 0);
  assert.doesNotMatch(JSON.stringify(report), /unsafe provider/);
});
