import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import bs58 from "bs58";
import {
  edgenetGenesis,
  inspectEdgenetMessage,
  inspectEdgenetTransfer,
} from "../src/capsules/edgenet.js";
import { rehearseEdgenetTransfer } from "../src/capsules/readiness-rehearsal.js";

const lamports = 1_000_000;
const consent = { sendOnEdgenet: true, lamports };
const final = { commitment: "finalized" };
const faucet = bs58.encode(new Uint8Array(64).fill(15));
const blockhash = bs58.encode(new Uint8Array(32).fill(42));
const system = "11111111111111111111111111111111";

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", async () =>
    assert.fail("Unexpected network request"),
  );
});

// Only the two disposable addresses and signature vary. The mocked ledger,
// blockhash, slots, amounts and failure stages are deterministic.
function fixture({ mode, amount = lamports, editSimulation } = {}) {
  const funding = 2 * (amount + 5000) + 1_000_000;
  const calls = [],
    stages = [];
  const onStage = (stage, id) => stages.push([stage, id]);
  const count = (method) => calls.filter((c) => c === method).length;
  const value = (slot, value) => ({ context: { slot }, value });
  let accounts, signed, simulated, quote;
  function reply(method, params) {
    calls.push(method);
    switch (method) {
      case "getGenesisHash":
        assert.deepEqual(params, []);
        return mode === "genesis" || (mode === "reset" && simulated)
          ? "other cluster"
          : edgenetGenesis;
      case "getMultipleAccounts": {
        assert.equal(params[1].commitment, "finalized");
        assert.equal(params[1].encoding, "base64");
        if (!accounts) {
          accounts = params[0];
          assert.equal(accounts.length, 2);
          assert.notEqual(accounts[0], accounts[1]);
          assert.ok(accounts.every((a) => bs58.decode(a).length === 32));
          return value(41, [null, mode === "existing" ? {} : null]);
        }
        assert.deepEqual(params[0], accounts);
        assert.equal(params[1].minContextSlot, 41);
        return value(42, [
          { owner: system, lamports: mode === "funds" ? funding + 1 : funding },
          null,
        ]);
      }
      case "requestAirdrop":
        assert.deepEqual(params, [accounts[0], funding, final]);
        return faucet;
      case "getLatestBlockhash":
        assert.deepEqual(params, [
          { commitment: "confirmed", minContextSlot: 42 },
        ]);
        return value(43, { blockhash });
      case "getFeeForMessage": {
        assert.deepEqual(params[1], {
          commitment: "confirmed",
          minContextSlot: 43,
        });
        quote = inspectEdgenetMessage(Buffer.from(params[0], "base64"));
        assert.equal(quote.sender, accounts[0]);
        assert.equal(quote.recipient, accounts[1]);
        assert.equal(quote.lamports, String(amount));
        assert.equal(quote.blockhash, blockhash);
        return value(44, mode === "fee" ? 5001 : 5000);
      }
      case "simulateTransaction":
        simulated = params[0];
        signed = inspectEdgenetTransfer(Buffer.from(simulated, "base64"));
        assert.equal(signed.transactionId, quote.transactionId);
        assert.deepEqual(params[1], {
          encoding: "base64",
          commitment: "confirmed",
          minContextSlot: 44,
          sigVerify: true,
          replaceRecentBlockhash: false,
        });
        return value(mode === "stale" ? 40 : 45, {
          err: mode === "preflight" ? "bad execution" : null,
          unitsConsumed: 150,
          fee: mode === "sim-fee" ? 5001 : 5000,
        });
      case "sendTransaction":
        assert.equal(stages.at(-1)[0], "sending");
        assert.equal(stages.at(-1)[1], signed.transactionId);
        assert.deepEqual(params, [
          simulated,
          {
            encoding: "base64",
            skipPreflight: false,
            preflightCommitment: "confirmed",
            maxRetries: 0,
            minContextSlot: 45,
          },
        ]);
        if (mode === "network") throw Error("Network interrupted.");
        return mode === "id" ? "unexpected" : signed.transactionId;
      case "getTransaction":
        assert.deepEqual(params, [
          signed.transactionId,
          {
            ...final,
            encoding: "base64",
            maxSupportedTransactionVersion: 2,
          },
        ]);
        return {
          transaction: [simulated, "base64"],
          slot: 46,
          version: 2,
          meta: {
            err: null,
            fee: 5000,
            status: { Ok: null },
            computeUnitsConsumed: mode === "over-limit" ? 20_001 : 150,
            preBalances: [funding, 0, 1],
            postBalances: [
              funding - amount - 5000,
              mode === "balances" ? amount - 1 : amount,
              1,
            ],
          },
        };
      default:
        assert.fail("Unexpected RPC method");
    }
  }
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.equal(init.referrerPolicy, "no-referrer");
    const { jsonrpc, id, method, params } = JSON.parse(init.body);
    assert.equal(jsonrpc, "2.0");
    const result = reply(method, params);
    if (method === "simulateTransaction" && editSimulation)
      return new Response(
        editSimulation(JSON.stringify({ jsonrpc, id, result })),
      );
    if (mode === "rejected" && method === "sendTransaction") {
      return Response.json({
        jsonrpc,
        id,
        error: { code: -1, message: "untrusted provider text" },
      });
    }
    return Response.json({ jsonrpc, id, result });
  });
  return {
    calls,
    stages,
    count,
    run: () =>
      rehearseEdgenetTransfer({ ...consent, lamports: amount, onStage }),
  };
}

test("rehearsal requires explicit consent, a bounded integer and no imported payment or override", async () => {
  for (const options of [
    undefined,
    {},
    { lamports },
    { ...consent, sendOnEdgenet: false },
    { ...consent, sendOnEdgenet: "true" },
    ...[999_999, 10_000_001, 1_000_000.5, NaN, "1000000"].map((lamports) => ({
      ...consent,
      lamports,
    })),
    ...[
      "sender",
      "recipient",
      "wire",
      "privateKey",
      "rpc",
      "instructions",
      "maxRetries",
    ].map((name) => ({ ...consent, [name]: "override" })),
  ])
    await assert.rejects(rehearseEdgenetTransfer(options));
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});

test("both allowed boundaries produce one fresh signed transfer with an exact fee and finalized balance changes", async () => {
  const senders = new Set();
  for (const amount of [lamports, 10_000_000]) {
    const { stages, count, run } = fixture({ amount });
    const result = await run();
    const tx = inspectEdgenetTransfer(result.wire);
    assert.equal(tx.lamports, String(amount));
    assert.equal(tx.transactionId, result.transactionId);
    assert.equal(
      result.record.transaction[0],
      Buffer.from(result.wire).toString("base64"),
    );
    assert.equal(result.faucetId, faucet);
    assert.ok(
      result.signMs >= 0 &&
        result.acceptedMs >= 0 &&
        result.observedMs >= result.acceptedMs,
    );
    assert.deepEqual(stages, [
      ["network", undefined],
      ["funding", undefined],
      ["preflight", undefined],
      ["sending", tx.transactionId],
      ["confirming", tx.transactionId],
    ]);
    for (const method of [
      "requestAirdrop",
      "simulateTransaction",
      "sendTransaction",
      "getTransaction",
    ])
      assert.equal(count(method), 1);
    assert.doesNotMatch(JSON.stringify(result), /secretKey|privateKey/);
    senders.add(tx.sender);
  }
  assert.equal(senders.size, 2);
});

test("wrong genesis or existing account stops before faucet and a reset stops before submission", async () => {
  for (const mode of ["genesis", "existing", "reset"]) {
    const { count, calls, run } = fixture({ mode });
    await assert.rejects(run());
    if (mode === "genesis") assert.deepEqual(calls, ["getGenesisHash"]);
    assert.equal(count("requestAirdrop"), mode === "reset" ? 1 : 0);
    assert.equal(count("simulateTransaction"), mode === "reset" ? 1 : 0);
    assert.equal(count("sendTransaction"), 0);
  }
});

test("unexpected funding, fee, stale slot or rejected simulation prevents submission", async () => {
  for (const mode of ["funds", "fee", "sim-fee", "stale", "preflight"]) {
    const { count, run } = fixture({ mode });
    await assert.rejects(run());
    assert.equal(count("requestAirdrop"), 1);
    assert.equal(
      count("simulateTransaction"),
      ["funds", "fee"].includes(mode) ? 0 : 1,
    );
    assert.equal(count("sendTransaction"), 0);
  }
});

test("rehearsal checks the signed compute limit independently before and after sending", async () => {
  for (const units of [0, 20_000, 20_001]) {
    const { count, stages, run } = fixture({
      editSimulation: (s) => s.replace('"unitsConsumed":150', '"unitsConsumed":' + units),
    });
    if (units === 20_000) {
      await run();
      assert.equal(count("sendTransaction"), 1);
    } else {
      await assert.rejects(run(), /preflight|compute/);
      assert.equal(count("sendTransaction"), 0);
      assert.ok(!stages.some(([stage]) => stage === "sending"));
    }
  }
  const { count, run } = fixture({ mode: "over-limit" });
  await assert.rejects(run(), /compute/);
  assert.equal(count("sendTransaction"), 1);
  assert.equal(count("getTransaction"), 1);
});

test("rehearsal stops before sending when the simulation exceeds the signed byte budget", async () => {
  const { count, run } = fixture({
    editSimulation: (s) => s.replace('"unitsConsumed":150', '$&,"loadedAccountsDataSize":65537'),
  });
  await assert.rejects(run(), /signed byte limit/);
  assert.equal(count("sendTransaction"), 0);
});

test("ambiguous simulation evidence stops the rehearsal before submission", async () => {
  for (const editSimulation of [
    (s) => s.replace('"err":', '"err":"untrusted provider text",$&'),
    (s) => s.replace('"slot":45', "$&.00000000000000001"),
    (s) => s.replace('"unitsConsumed":150', "$&.00000000000000001"),
    (s) => s.replace('"fee":5000', '"fee":5e3'),
  ]) {
    const { count, stages, run } = fixture({ editSimulation });
    await assert.rejects(run(), {
      message: "Could not confirm Edgenet simulateTransaction.",
    });
    assert.equal(count("simulateTransaction"), 1);
    assert.equal(count("sendTransaction"), 0);
    assert.ok(!stages.some(([stage]) => stage === "sending"));
  }
});

test("an ambiguous send, rejected send or mismatched ID preserves the announced ID and never retries", async () => {
  for (const mode of ["network", "rejected", "id"]) {
    const { count, stages, run } = fixture({ mode });
    await assert.rejects(
      run(),
      (e) => !e.message.includes("untrusted provider text"),
    );
    assert.equal(count("sendTransaction"), 1);
    assert.equal(count("getTransaction"), 0);
    assert.equal(stages.at(-1)[0], "sending");
    assert.match(stages.at(-1)[1], /^[0-9a-f]{64}$/);
  }
});

test("a finalized record with incorrect recipient credit fails without a second submission", async () => {
  const { count, run } = fixture({ mode: "balances" });
  await assert.rejects(run());
  assert.equal(count("sendTransaction"), 1);
  assert.equal(count("getTransaction"), 1);
});
