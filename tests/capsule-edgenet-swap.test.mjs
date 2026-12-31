import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import bs58 from "bs58";
import proof from "../examples/solana/edgenet-ml-dsa-swap.json" with { type: "json" };
import { edgenetGenesis } from "../src/capsules/edgenet.js";
import { TOKEN_PROGRAM_ID } from "../src/capsules/token.js";
import { inspectTypedTransaction } from "../src/capsules/typed-signers.js";
import {
  assembleEdgenetSwap,
  buildEdgenetSwap,
  inspectEdgenetSwap,
  inspectEdgenetSwapMessage,
  inspectEdgenetSwapSettlement,
  planEdgenetSwap,
  lookupEdgenetSwap,
  verifyEdgenetSwapSettlement,
} from "../src/capsules/edgenet-swap.js";

const { record, terms, transactionId } = proof;
const wire = Buffer.from(record.transaction[0], "base64");
const expected = { wire, terms, transactionId };
const message = wire.subarray(0, 310);
const signer = (i) => ({
  publicKey: wire.subarray(i + 2, i + 1314),
  signature: wire.subarray(i + 1314, i + 3734),
});
const buyer = signer(310),
  seller = signer(4044);
const system = "11111111111111111111111111111111";
const bank = (slot, value) => ({ context: { slot }, value });
const change = (offset) => {
  const bytes = Buffer.from(wire);
  bytes[offset] ^= 1;
  return bytes;
};
beforeEach((t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
});

test("the actual native swap has only two ML-DSA-44 signers, exactly matched terms and both balance changes", () => {
  assert.equal(record.slot, 607920);
  assert.equal(wire.length, 7778);
  assert.equal(
    transactionId,
    "9ef57c1fbf749e065396b1ec809c642328590f18cc1a8a0d22f15a72d241f0f7",
  );
  const typed = inspectTypedTransaction(wire);
  assert.deepEqual(typed.programs, [system, TOKEN_PROGRAM_ID]);
  assert.equal(typed.allMlDsa44, true);
  assert.deepEqual(
    typed.signers.map((s) => s.address),
    [terms.buyer, terms.seller],
  );
  assert.deepEqual(Buffer.from(buildEdgenetSwap(terms)), message);
  const action = inspectEdgenetSwapMessage(message, terms);
  assert.equal(action.source, "BgP5NYcsehQSQ7jcyYDBovMv8k1BYa85U4f2NLHwtvfg");
  assert.equal(
    action.destination,
    "J9okHkJw2w81koijjQJevcGc3eVDGS9iA2KNzUreekQY",
  );
  assert.equal(action.transactionId, transactionId);
  assert.deepEqual(
    Buffer.from(assembleEdgenetSwap({ terms, buyer, seller })),
    wire,
  );
  const signed = inspectEdgenetSwap(wire, terms);
  assert.equal(signed.feePayer, terms.buyer);
  assert.equal(signed.feePayerScheme, "ML-DSA-44");
  assert.equal(signed.signaturesVerified, true);
  assert.deepEqual(inspectEdgenetSwapSettlement(record, expected), {
    ...signed,
    slot: 607920,
    feeLamports: 10000,
    buyerDebitLamports: 1010000,
    sellerCreditLamports: 1000000,
    buyerTokenCredit: "1000000",
    sellerTokenDebit: "1000000",
    finalized: false,
  });
});

test("reject substituted counterparties, effects, amounts, signers, signatures and message framing", () => {
  for (const patch of [
    { buyer: terms.seller },
    { mint: terms.buyer },
    { seller: terms.mint },
    { blockhash: terms.mint },
    { decimals: 9 },
    { tokenAmount: "1000001" },
    { lamports: "999999" },
    { tokenAmount: "0" },
    { tokenAmount: "18446744073709551616" },
    { lamports: "1000000001" },
    { lamports: 1000000 },
    { lamports: "01" },
    { network: "mainnet-beta" },
  ])
    assert.throws(() =>
      inspectEdgenetSwapMessage(message, { ...terms, ...patch }),
    );
  for (const patch of [
    { buyer: seller, seller: buyer },
    { buyer: { ...buyer, signature: seller.signature } },
    { seller: { ...seller, signature: buyer.signature } },
    { seller: { ...seller, secretKey: new Uint8Array(1) } },
    { send: true },
  ])
    assert.throws(() =>
      assembleEdgenetSwap({ terms, buyer, seller, ...patch }),
    );
  for (const i of [
    0, 1, 2, 3, 4, 8, 40, 41, 42, 74, 106, 138, 170, 202, 234, 266, 270, 274,
    278, 282, 284, 288, 296, 299, 300, 301, 309, 310, 311, 312, 1624, 4043,
    4044, 4045, 4046, 5358, 7777,
  ])
    assert.throws(() => inspectEdgenetSwap(change(i), terms));
  assert.throws(() => inspectEdgenetSwap(wire.subarray(0, 4044), terms));
  assert.throws(() =>
    inspectEdgenetSwap(Buffer.concat([wire, Buffer.of(0)]), terms),
  );
});

test("the snapshot must reconcile every SOL balance, SPL account, authority, decimal and raw unit", () => {
  const inspect = (patch) =>
    inspectEdgenetSwapSettlement({ ...record, ...patch }, expected);
  for (const patch of [
    { version: 1 },
    { slot: 0 },
    { slot: 2 ** 54 },
    { transactionIndex: "0" },
    { transaction: [record.transaction[0], "base58"] },
    { transaction: [change(7777).toString("base64"), "base64"] },
  ])
    assert.throws(() => inspect(patch));
  const { meta } = record;
  for (const patch of [
    { err: "InstructionError" },
    { status: { Err: {} } },
    { fee: 5000 },
    { rewards: [{}] },
    { innerInstructions: [{}] },
    { loadedAddresses: { writable: [terms.seller], readonly: [] } },
    { preBalances: [0] },
    { postBalances: [...meta.postBalances, 0] },
    { preTokenBalances: [] },
    { postTokenBalances: [...meta.postTokenBalances, {}] },
  ])
    assert.throws(() => inspect({ meta: { ...meta, ...patch } }));
  for (const name of ["preBalances", "postBalances"]) {
    for (const index of meta[name].keys()) {
      const values = [...meta[name]];
      values[index]++;
      assert.throws(() => inspect({ meta: { ...meta, [name]: values } }));
    }
  }
  for (const name of ["preTokenBalances", "postTokenBalances"]) {
    for (const index of [0, 1]) {
      for (const patch of [
        { owner: terms.mint },
        { mint: terms.seller },
        { programId: system },
        { accountIndex: 3 - index },
        { uiTokenAmount: { decimals: 6, amount: "1" } },
        { uiTokenAmount: { decimals: 6, amount: "00" } },
        {
          uiTokenAmount: {
            decimals: 5,
            amount: meta[name][index].uiTokenAmount.amount,
          },
        },
      ]) {
        const rows = structuredClone(meta[name]);
        Object.assign(rows[index], patch);
        assert.throws(() => inspect({ meta: { ...meta, [name]: rows } }));
      }
    }
  }
});

function fakeRpc(results) {
  const calls = [];
  globalThis.fetch.mock.mockImplementation(async (url, init) => {
    const { method, params, id } = JSON.parse(init.body);
    calls.push({ method, params });
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    assert.ok(Object.hasOwn(results, method), "unexpected RPC method");
    return Response.json({ jsonrpc: "2.0", id, result: results[method] });
  });
  return calls;
}

test("swap settlement and public lookup enforce the swap's own 200,000 CU limit", async () => {
  const copy = structuredClone(record);
  const inspect = () => inspectEdgenetSwapSettlement(copy, expected);
  const baseline = inspect();
  delete copy.meta.computeUnitsConsumed;
  assert.deepEqual(inspect(), baseline);
  for (const units of [null, 0, 20_001, 200_000]) {
    copy.meta.computeUnitsConsumed = units;
    assert.deepEqual(inspect(), baseline);
  }
  fakeRpc({ getGenesisHash: edgenetGenesis, getTransaction: copy });
  const observed = { ...baseline, finalized: true };
  assert.deepEqual(await lookupEdgenetSwap(transactionId), observed);
  assert.deepEqual(await verifyEdgenetSwapSettlement(expected), observed);
  for (const units of [200_001, "255", false]) {
    copy.meta.computeUnitsConsumed = units;
    assert.throws(inspect, /compute/);
    await assert.rejects(lookupEdgenetSwap(transactionId), /compute/);
    await assert.rejects(verifyEdgenetSwapSettlement(expected), /compute/);
  }
});

test("the SDK matches its independent terms and ID before reading finality, never sending signed bytes to the RPC", async () => {
  const results = { getGenesisHash: edgenetGenesis, getTransaction: record };
  const calls = fakeRpc(results);
  for (const patch of [
    { terms: { ...terms, tokenAmount: "999999" } },
    { wire: change(7777) },
    { transactionId: "0".repeat(64) },
    { send: true },
    { endpoint: "https://other.invalid" },
  ])
    await assert.rejects(
      verifyEdgenetSwapSettlement({ ...expected, ...patch }),
    );
  assert.equal(calls.length, 0);
  const live = await verifyEdgenetSwapSettlement(expected);
  assert.equal(live.finalized, true);
  assert.deepEqual(calls, [
    { method: "getGenesisHash", params: [] },
    {
      method: "getTransaction",
      params: [
        transactionId,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 2,
        },
      ],
    },
  ]);
  results.getTransaction = null;
  await assert.rejects(verifyEdgenetSwapSettlement(expected), {
    code: "QAVVI_NOT_FINALIZED",
  });
  results.getGenesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  await assert.rejects(verifyEdgenetSwapSettlement(expected), /genesis/);
  assert.equal(calls.at(-1).method, "getGenesisHash");
});

// Synthetic RPC data exercises planning against the original offer, without
// fetching accounts that subsequently changed or using any secret key.
function fixture() {
  const account = (data, lamports, owner = TOKEN_PROGRAM_ID) => ({
    data: [data.toString("base64"), "base64"],
    lamports,
    owner,
    space: data.length,
    executable: false,
  });
  const token = (owner, balance) => {
    const data = Buffer.alloc(165);
    data.set(bs58.decode(terms.mint));
    data.set(bs58.decode(owner), 32);
    data.writeBigUInt64LE(balance, 64);
    data[108] = 1;
    return data;
  };
  const mint = Buffer.alloc(82);
  mint.writeBigUInt64LE(1000000n, 36);
  mint.set([6, 1], 44);
  const accounts = [
    account(Buffer.alloc(0), 2000000, system),
    account(Buffer.alloc(0), 1000000, system),
    account(token(terms.seller, 1000000n), 2039280),
    account(token(terms.buyer, 0n), 2039280),
    account(mint, 1461600),
  ];
  const results = {
    getGenesisHash: edgenetGenesis,
    getVersion: { "solana-core": "5.0.0-alpha.2" },
    getSlot: 100,
    getMinimumBalanceForRentExemption: 890880,
    getAccountInfo: bank(
      101,
      account(
        Buffer.from("AQAAAAAAAAAA", "base64"),
        953520,
        "Feature111111111111111111111111111111111111",
      ),
    ),
    getMultipleAccounts: bank(102, accounts),
    getLatestBlockhash: bank(103, {
      blockhash: terms.blockhash,
      lastValidBlockHeight: 230,
    }),
    getFeeForMessage: bank(104, 10000),
  };
  const { blockhash, ...intent } = terms;
  const input = {
    ...intent,
    buyerPublicKey: buyer.publicKey,
    sellerPublicKey: seller.publicKey,
  };
  return { input, results, accounts, calls: fakeRpc(results) };
}

test("planning binds the exact test wallets, classic SPL mint, canonical token accounts, network fee and blockhash", async () => {
  const { input, calls } = fixture();
  const plan = await planEdgenetSwap(input);
  assert.deepEqual(plan.terms, terms);
  assert.deepEqual(Buffer.from(plan.message), message);
  assert.equal(plan.broadcastSupported, false);
  assert.equal(plan.slot, 104);
  assert.equal(plan.feeLamports, 10000);
  const { source, destination } = inspectEdgenetSwapMessage(message, terms);
  assert.deepEqual(calls.at(-3).params, [
    [terms.buyer, terms.seller, source, destination, terms.mint],
    { commitment: "finalized", encoding: "base64", minContextSlot: 101 },
  ]);
  assert.deepEqual(calls.at(-1).params, [
    message.toString("base64"),
    { commitment: "finalized", minContextSlot: 103 },
  ]);
  assert.ok(
    !JSON.stringify(calls).includes(
      Buffer.from(buyer.publicKey).toString("base64"),
    ),
  );
});

test("planning rejects misbound accounts, bad features, mint authorities, stale state and insufficient funds", async () => {
  const { input, results, calls, accounts } = fixture();
  for (const patch of [
    { send: true },
    { buyerPublicKey: seller.publicKey },
    { sellerPublicKey: buyer.publicKey },
    { secretKey: new Uint8Array(1) },
    { network: "mainnet-beta" },
    { decimals: 9 },
  ])
    await assert.rejects(planEdgenetSwap({ ...input, ...patch }));
  assert.equal(calls.length, 0);
  const bad = (index, patch) =>
    accounts.map((row, i) => (i === index ? { ...row, ...patch } : row));
  function edited(index, offset, value) {
    const bytes = Buffer.from(accounts[index].data[0], "base64");
    bytes[offset] = value;
    return bad(index, { data: [bytes.toString("base64"), "base64"] });
  }
  for (const rows of [
    bad(0, { lamports: 1900879 }),
    bad(1, { lamports: 1 }),
    bad(2, { owner: system }),
    edited(2, 64, 0),
    edited(3, 72, 1),
    edited(2, 108, 2),
    edited(3, 129, 1),
    edited(4, 0, 1),
    edited(4, 46, 1),
    edited(4, 44, 9),
    [accounts[0], accounts[1], accounts[3], accounts[2], accounts[4]],
  ]) {
    results.getMultipleAccounts = bank(102, rows);
    await assert.rejects(planEdgenetSwap(input));
  }
  for (const patch of [
    { getMultipleAccounts: bank(100, accounts) },
    { getFeeForMessage: bank(104, 10001) },
    { getFeeForMessage: bank(102, 10000) },
    { getAccountInfo: bank(101, null) },
    { getGenesisHash: "wrong" },
  ]) {
    const original = { ...results, getMultipleAccounts: bank(102, accounts) };
    Object.assign(results, original, patch);
    await assert.rejects(planEdgenetSwap(input));
    Object.assign(results, original);
  }
});

test("the historical verifier is offline by default and the pilot requires exact explicit opt-in", () => {
  const run = (script, ...args) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(99)",
        fileURLToPath(
          new URL("../examples/solana/" + script + ".mjs", import.meta.url),
        ),
        ...args,
      ],
      { timeout: 30000, encoding: "utf8" },
    );
  const report = run("edgenet-swap");
  assert.equal(report.status, 0, report.stderr);
  const output = JSON.parse(report.stdout);
  assert.equal(output.swap.finalized, false);
  assert.equal(output.swap.signatures, 2);
  assert.equal(output.setup.scheme, "Ed25519");
  assert.equal(output.hardwareVerified, false);
  assert.equal(run("edgenet-swap", "--send-on-edgenet").status, 2);
  assert.equal(run("edgenet-swap-pilot").status, 0);
  assert.equal(
    run("edgenet-swap-pilot", "--send-on-edgenet", "--other").status,
    2,
  );
});

test("public lookup verifies both signatures and binds every decoded field to the supplied hex ID", async () => {
  const results = { getGenesisHash: edgenetGenesis, getTransaction: record };
  const calls = fakeRpc(results);
  await assert.rejects(lookupEdgenetSwap("invalid"));
  assert.equal(calls.length, 0);
  const swap = await lookupEdgenetSwap(transactionId);
  assert.deepEqual(swap, {
    ...inspectEdgenetSwapSettlement(record, expected),
    finalized: true,
  });
  await assert.rejects(lookupEdgenetSwap("0".repeat(64)));
  for (const i of [1, 42, 74, 170, 288, 301, 309, 4040, 7777]) {
    results.getTransaction = {
      ...record,
      transaction: [change(i).toString("base64"), "base64"],
    };
    await assert.rejects(lookupEdgenetSwap(transactionId));
  }
  results.getTransaction = null;
  await assert.rejects(lookupEdgenetSwap(transactionId), {
    code: "QAVVI_NOT_FINALIZED",
  });
});
