import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { readFileSync } from "node:fs";
import bs58 from "bs58";
import { genesis } from "../src/capsules/devnet-rpc.js";
import {
  inspectVectorSwapSettlement as inspect,
  verifyVectorSwapSettlement as verify,
} from "../src/capsules/vector-settlement.js";

const json = (path) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const signed = json("./fixtures/vector/06-swap.json");
const policy = json("./fixtures/vector/06-swap-policy.json");
const priorState = json("./fixtures/vector/06-swap-prior.json");
const archive = json("../examples/quantum-readiness/evidence/rpc/06-swap.json");
const expected = {
  wire: new Uint8Array(Buffer.from(signed.transaction[0], "base64")),
  priorState,
  policy,
  outputDecimals: 6,
  maxFeeLamports: "5000",
  maxPayerDebitLamports: "1513950",
};

beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
});

function modified(change) {
  const record = structuredClone(archive);
  change(record.meta, record);
  return record;
}

test("the recorded Vector swap settles above its floor and reports distinct payer and wallet debits", () => {
  const r = inspect(archive, expected);
  assert(Object.isFrozen(r));
  assert.deepEqual(r, {
    transactionId: signed.signature,
    slot: signed.slot,
    validUntilSlot: "535977891",
    feePayer: policy.feePayer,
    feePayerScheme: "Ed25519",
    vector: priorState[0].vector,
    scheme: "Falcon-512",
    wallet: policy.wallet,
    pool: policy.pool,
    inputMint: "So11111111111111111111111111111111111111112",
    inputAccount: "HYiQSJxci5sHjrMvLGuKHRNJBJiCThKKKrcvZLXYSiwv",
    inputVault: policy.inputVault,
    inputLamports: "10000000",
    outputMint: policy.outputMint,
    outputAccount: "AmrqFJhTVtAMLVt5tiRQhKjdiV6QfnXUaJrE6Ukz5LBk",
    outputVault: policy.outputVault,
    outputDecimals: 6,
    minimumOutputUnits: "98113",
    outputUnits: "99144",
    feeLamports: "5000",
    payerDebitLamports: "1513950",
    walletDebitLamports: "9245525",
    inputAccountRentLamports: "754475",
    outputAccountRentLamports: "754475",
    outputAccountCreated: true,
    signaturesChecked: true,
    instructionsBound: true,
    balancesMatched: true,
    innerInstructionsMatched: true,
    executionSource: "rpc",
    rpcFinalized: false,
    executionVerified: false,
    finalityVerified: false,
  });
  assert.equal(fetch.mock.callCount(), 0);
});

test("raw RPC numbers and a different ordering of balance rows match the archived decimal integers", () => {
  const raw = modified((m, r) => {
    r.slot = Number(r.slot);
    m.fee = Number(m.fee);
    m.preBalances = m.preBalances.map(Number);
    m.postBalances = m.postBalances.map(Number);
    m.preTokenBalances.reverse();
    m.postTokenBalances.reverse();
    m.loadedAccountsDataSize = 64 * 1024 * 1024;
    delete m.status;
    delete m.loadedAddresses;
    // Ignore untrusted display strings. Only integer base units are evidence.
    m.postTokenBalances[1].uiTokenAmount.uiAmountString = "1000000";
  });
  assert.deepEqual(inspect(raw, expected), inspect(archive, expected));
});

test("the idempotent setup may find an existing output ATA, with only the new credit counted", () => {
  const existing = modified((m) => {
    m.preBalances[4] = m.postBalances[4];
    m.postBalances[0] = String(BigInt(m.postBalances[0]) + 754475n);
    m.innerInstructions.splice(1, 1);
    const prior = structuredClone(m.postTokenBalances[1]);
    prior.uiTokenAmount.amount = "1000";
    m.preTokenBalances.push(prior);
    m.postTokenBalances[1].uiTokenAmount.amount = "100144";
  });
  const r = inspect(existing, { ...expected, maxPayerDebitLamports: "759475" });
  assert.equal(r.outputUnits, "99144");
  assert.equal(r.outputAccountCreated, false);
  assert.equal(r.outputAccountRentLamports, "0");
  assert.equal(r.payerDebitLamports, "759475");
  existing.meta.preTokenBalances.pop();
  assert.throws(() => inspect(existing, expected), /balance/);
});

test("check both signature layers, exact policy, prior state, decimals and spending limits", async () => {
  const badWire = expected.wire.slice();
  badWire[badWire.length - 1] ^= 1;
  const wrongPolicy = (delta) => ({ policy: { ...policy, ...delta } });
  const wrongKey = Buffer.from(priorState[0].publicKeyBase64, "base64");
  wrongKey[20] ^= 1;
  for (const patch of [
    { wire: badWire },
    { wire: new Uint8Array(4097) },
    { priorState: [{ ...priorState[0], previousNonce: policy.wallet }] },
    {
      priorState: [
        { ...priorState[0], publicKeyBase64: wrongKey.toString("base64") },
      ],
    },
    wrongPolicy({ wallet: policy.feePayer }),
    wrongPolicy({ feePayer: policy.wallet }),
    wrongPolicy({ outputMint: policy.pool }),
    wrongPolicy({ outputVault: policy.inputVault }),
    wrongPolicy({ maxInputLamports: "9999999" }),
    wrongPolicy({ minOutputUnits: "98114" }),
    { maxFeeLamports: "4999" },
    { maxFeeLamports: 5000 },
    { maxFeeLamports: "05000" },
    { maxPayerDebitLamports: "0" },
    { maxPayerDebitLamports: "5000" },
    { maxPayerDebitLamports: "18446744073709551616" },
    { outputDecimals: -0 },
    { outputDecimals: 256 },
    { outputDecimals: "6" },
    { extra: "credential" },
  ]) {
    await assert.rejects(verify({ ...expected, ...patch }));
  }
  assert.equal(fetch.mock.callCount(), 0);
  assert.throws(
    () => inspect(archive, { ...expected, maxPayerDebitLamports: "1513949" }),
    /payer debit/,
  );
  assert.throws(
    () => inspect(archive, { ...expected, outputDecimals: 7 }),
    /balance/,
  );
});

test("only the exact signed v1 transaction and a successful observation within its validity window match", () => {
  const signature = signed.signature;
  assert.deepEqual(
    inspect({ ...archive, signature, transactionId: signature }, expected),
    inspect(archive, expected),
  );
  for (const patch of [
    { error: { code: 100 } },
    { result: null },
    { jsonrpc: "2.0" },
    { signature, transactionId: policy.wallet },
    { version: 0 },
    { version: "1" },
    { meta: null },
    { slot: 0 },
    { slot: "0535977736" },
    { slot: 535977892 },
    { slot: 5.5 },
    { transaction: [signed.transaction[0] + "\n", "base64"] },
    { transaction: [signed.transaction[0], "base58"] },
    { transaction: [signed.transaction[0], "base64", 0] },
    { transaction: json("./fixtures/vector/07-airlock.json").transaction },
    { signature: policy.wallet },
  ])
    assert.throws(() => inspect({ ...archive, ...patch }, expected));
  for (const patch of [
    { err: { InstructionError: [4, "InvalidArgument"] } },
    { error: "AccountInUse" },
    { err: undefined },
    { fee: "4999" },
    { fee: "5001" },
    { status: { Err: null } },
    { status: { Ok: null, Err: null } },
    { status: { Ok: false } },
    { computeUnitsConsumed: 1400001 },
    { computeUnitsConsumed: "-1" },
    { loadedAccountsDataSize: 64 * 1024 * 1024 + 1 },
    { loadedAccountsDataSize: "1" },
    { loadedAddresses: { writable: [], readonly: [policy.wallet] } },
    { rewards: [{ lamports: 1 }] },
  ])
    assert.throws(() =>
      inspect({ ...archive, meta: { ...archive.meta, ...patch } }, expected),
    );
});

test("account creations, rent recovery, exact WSOL input and all remaining lamports must balance", () => {
  for (const change of [
    (m) => m.preBalances.pop(),
    (m) => m.postBalances.push(0),
    (m) => {
      m.preBalances[12] = -0;
    },
    (m) => {
      m.preBalances[5] = Number.MAX_SAFE_INTEGER + 1;
    },
    (m) => {
      m.postBalances[6] = "1.5";
    },
    (m) => {
      m.postBalances[0] = "75216251";
    },
    (m) => {
      m.postBalances[7] = "9000000";
    },
    (m) => {
      m.postBalances[5] = "17510986585883";
    },
    (m) => {
      m.preBalances[8] = m.postBalances[8] = 1;
    },
    (m) => {
      m.postBalances[4] = "754474";
    },
    (m) => {
      m.postBalances[18] = "1";
    },
    (m) => {
      m.postBalances[3]++;
      m.postBalances[1]--;
    },
    (m) => {
      m.preBalances[5] = "17510975097444";
      m.postBalances[5] = "17510985097444";
    },
  ])
    assert.throws(() => inspect(modified(change), expected));
});

test("require exactly the two pool vaults and the intended user account in token movements", () => {
  for (const change of [
    (m) => m.preTokenBalances.pop(),
    (m) => m.postTokenBalances.push(m.postTokenBalances[0]),
    (m) => {
      m.postTokenBalances[0] = m.postTokenBalances[1];
    },
    (m) => {
      m.postTokenBalances[1].owner = policy.feePayer;
    },
    (m) => {
      m.preTokenBalances[1].owner = policy.wallet;
    },
    (m) => {
      m.postTokenBalances[1].accountIndex = 8;
    },
    (m) => {
      m.preTokenBalances[0].accountIndex = "2";
    },
    (m) => {
      m.preTokenBalances[0].mint = policy.inputVault;
    },
    (m) => {
      m.postTokenBalances[2].programId = policy.pool;
    },
    (m) => {
      m.postTokenBalances[2].uiTokenAmount.decimals = 6;
    },
    (m) => {
      m.preTokenBalances[0].uiTokenAmount.amount = "173978902479";
    },
    (m) => {
      m.postTokenBalances[1].uiTokenAmount.amount = "099144";
    },
    (m) => {
      m.postTokenBalances[1].uiTokenAmount.amount = 99144;
    },
    (m) => {
      m.postTokenBalances[2].uiTokenAmount.amount = "17510985097445";
    },
    (m) => {
      m.preTokenBalances[1].uiTokenAmount.amount = "18446744073709551616";
    },
  ])
    assert.throws(() => inspect(modified(change), expected));
});

test("even internally consistent RPC movements below the signed minimum fail", () => {
  function atOutput(units) {
    return modified((m) => {
      m.postTokenBalances[0].uiTokenAmount.amount = String(
        173978902478n - units,
      );
      m.postTokenBalances[1].uiTokenAmount.amount = String(units);
      const transfer = m.innerInstructions[2].instructions[4];
      const bytes = Buffer.from(bs58.decode(transfer.data));
      bytes.writeBigUInt64LE(units, 1);
      transfer.data = bs58.encode(bytes);
    });
  }
  assert.throws(() => inspect(atOutput(98112n), expected), /balance/);
  const boundary = inspect(atOutput(98113n), expected);
  assert.equal(boundary.outputUnits, boundary.minimumOutputUnits);
  assert.equal(boundary.executionVerified, false);
});

test("both ATA creations and all six inner trade calls must match, including nested programs and order", () => {
  const altered = (fn) => modified((m) => fn(m.innerInstructions));
  const cases = [
    (groups) => groups.pop(),
    (groups) => groups.push(groups[2]),
    (groups) => groups.reverse(),
    (groups) => {
      groups[2].index = 3;
    },
    (groups) => {
      groups[2].instructions[3].stackHeight = 2;
    },
    (groups) => {
      groups[2].instructions[4].programIdIndex = 17;
    },
    (groups) => {
      groups[2].instructions[4].accounts[2] = 0;
    },
    (groups) => {
      groups[2].instructions[5].accounts[1] = 0;
    },
    (groups) => groups[2].instructions.push(groups[2].instructions[4]),
    (groups) => groups[1].instructions.splice(2, 1),
  ];
  for (const [i, group] of archive.meta.innerInstructions.entries()) {
    for (const j of group.instructions.keys()) {
      cases.push((groups) => {
        groups[i].instructions[j].data += "1";
      });
    }
  }
  for (const change of cases)
    assert.throws(
      () => inspect(altered(change), expected),
      /inner instructions/,
    );
});

function endpoint(results) {
  const queries = [];
  const request = async (url, init) => {
    assert.equal(url, "https://api.devnet.solana.com");
    assert.equal(init.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const { id, method, params } = JSON.parse(init.body);
    queries.push({ method, params });
    assert(queries.length <= results.length);
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: results[queries.length - 1],
    });
  };
  return { queries, request };
}

test("online mode sends only the verified transaction ID after the devnet genesis check and snapshots caller inputs", async () => {
  const { queries, request } = endpoint([genesis, archive]);
  const app = structuredClone(expected);
  const pending = verify(app, request);
  app.wire.fill(0);
  app.policy.outputMint = policy.wallet;
  app.maxPayerDebitLamports = "0";
  app.outputDecimals = 3;
  assert.deepEqual(await pending, {
    ...inspect(archive, expected),
    rpcFinalized: true,
  });
  assert.deepEqual(queries, [
    { method: "getGenesisHash", params: [] },
    {
      method: "getTransaction",
      params: [
        signed.signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 1,
        },
      ],
    },
  ]);
});

test("wrong network, missing history, mismatched or oversized live records fail without retry", async () => {
  for (const [responses, message] of [
    [["unknown"], /network/],
    [[genesis, null], { code: "QAVVI_NOT_FINALIZED" }],
    [[genesis, { ...archive, transactionId: policy.wallet }], /mismatch/],
    [[genesis, { ...archive, jsonrpc: "2.0" }], /envelope/],
    [[genesis, { ...archive, slot: 535977892 }], /expiry/],
    [[genesis, { ...archive, padding: " ".repeat(33000) }], /RPC/],
  ]) {
    const { queries, request } = endpoint(responses);
    await assert.rejects(verify(expected, request), message);
    assert.equal(queries.length, responses.length);
  }
});
