import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { verifyDevnetPqSwapSettlement as verify } from "../src/capsules/pq-settlement.js";
import { associatedTokenAddress } from "../src/capsules/token.js";
import { pda } from "../src/capsules/wire.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { createSwapMessage } from "../src/capsules/swap.js";
import { deriveDevnetVector, vectorPlan } from "../src/capsules/vector-v1.js";

import {
  inspectDevnetPqSwap,
  verifyDevnetPqSwap,
} from "../src/capsules/pq-swap.js";
import {
  createSolanaWorker,
  reviewSolanaTransaction,
} from "../src/capsules/solana.js";
import { createSolanaReview } from "../src/capsules/review.js";
import { matchSwap, parseMatch, readSwap } from "../cli/match-swap.mjs";

const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const vector = "74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv";
const sysvar = "Sysvar1nstructions1111111111111111111111111";
const ray = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const config = "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy";
const pool = "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi";
const vaultOwner = "CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq";
const observation = "CvAn1Ux7rgyNt5WJSZ7GSHm8h8LpJ9kZBxZ6qh1m3tM";
const wsol = "So11111111111111111111111111111111111111112";
const usdc = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const solVault = "27BrJmur5Yyr3sdy3tahMEgmxHHfL37rZrbgG6UVDLWj";
const usdcVault = "8DqEa86tbnLEg77DbkK59aEwobuGG9oDg7A3gZbq8yYd";
const u64 = (value) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

// Offline fixture with a real Ed25519 payer signature over an independent
// SIMD-0385 encoding. The 2,420-byte authorization is opaque here and never
// sent. The integration case also has a valid ML-DSA-44 authorization.
function fixture({
  reverse = false,
  out = 13000n,
  mutate,
  integrate = false,
} = {}) {
  const seed = randomBytes(32);
  const feePayer = bs58.encode(ed25519.getPublicKey(seed));
  const pair = integrate ? ml_dsa44.keygen(randomBytes(32)) : null;
  const authority = pair
    ? deriveDevnetVector(pair.publicKey)
    : pda([Buffer.from("vector"), Uint8Array.of(5), randomBytes(32)], vector);
  const [inputMint, outputMint] = reverse ? [usdc, wsol] : [wsol, usdc];
  const [inputVault, outputVault] = reverse
    ? [usdcVault, solVault]
    : [solVault, usdcVault];
  const [inputDecimals, outputDecimals] = reverse ? [6, 9] : [9, 6];
  const source = associatedTokenAddress(authority, inputMint);
  const destination = associatedTokenAddress(authority, outputMint);
  const amountIn = "1000000";
  const minimumAmountOut = "12000";

  // Shuffle both writable and read-only key groups. CPI indices, wrapped
  // SOL and token deltas must resolve through this exact signed table.
  const writable = [
    pool,
    outputVault,
    source,
    inputVault,
    authority,
    destination,
    observation,
  ];
  const readonly = [
    ray,
    config,
    inputMint,
    vaultOwner,
    vector,
    sysvar,
    outputMint,
    token,
  ];
  let keys = [
    feePayer,
    ...(reverse ? writable.reverse() : writable),
    ...(reverse ? readonly.reverse() : readonly),
  ];
  const index = (key) => keys.indexOf(key);
  const accounts = [
    authority,
    vaultOwner,
    config,
    pool,
    source,
    destination,
    inputVault,
    outputVault,
    token,
    token,
    inputMint,
    outputMint,
    observation,
  ];
  const swap = [
    143,
    190,
    90,
    218,
    196,
    30,
    51,
    222,
    ...u64(amountIn),
    ...u64(minimumAmountOut),
  ];
  const prefix = Buffer.from([
    0x81,
    1,
    0,
    8,
    12,
    0,
    0,
    0,
    ...randomBytes(32),
    2,
    16,
  ]);
  const configValues = Buffer.alloc(8);
  configValues.writeUInt32LE(600000, 0);
  configValues.writeUInt32LE(64 * 1024 * 1024, 4);
  const headers = Buffer.from([
    index(vector),
    2,
    125,
    9,
    index(vector),
    16,
    31,
    0,
  ]);
  const advance = Buffer.from([
    index(authority),
    index(sysvar),
    0,
    ...u64(1000),
    ...randomBytes(2420),
  ]);
  const pass = Buffer.from([
    ...[sysvar, authority, ray, ...accounts].map(index),
    1,
    1,
    0,
    1,
    13,
    24,
    0,
    ...swap,
  ]);
  const table = keys.map((key) => bs58.decode(key));
  mutate?.({ prefix, table, headers, advance, pass, configValues });
  let message = Buffer.concat([
    prefix,
    ...table,
    configValues,
    headers,
    advance,
    pass,
  ]);
  let proof;
  if (pair) {
    const nonce = randomBytes(32);
    const blockhash = bs58.encode(randomBytes(32));
    const policy = {
      kind: "raydium-swap",
      sender: authority,
      genesisHash: genesis,
      pool,
      ammConfig: config,
      inputMint,
      outputMint,
      inputDecimals,
      outputDecimals,
      maxAmountIn: amountIn,
      minAmountOut: minimumAmountOut,
    };
    proof = {
      version: "qavvi.devnet.vector.ml-dsa-44.v1",
      publicKey: Buffer.from(pair.publicKey).toString("base64"),
      nonce: nonce.toString("base64"),
      validUntil: 1000,
      feePayer,
      policy,
      blockhash,
    };
    const plan = vectorPlan({
      publicKey: pair.publicKey,
      nonce,
      validUntil: 1000,
      feePayer,
      message: createSwapMessage({
        sender: authority,
        genesisHash: genesis,
        pool,
        ammConfig: config,
        inputMint,
        outputMint,
        amountIn,
        minimumAmountOut,
        recentBlockhash: blockhash,
      }),
    });
    const authorization = ml_dsa44.sign(plan.payload, pair.secretKey);
    pair.secretKey.fill(0);
    message = plan.build(authorization);
    keys = Array.from({ length: message[41] }, (_, i) =>
      bs58.encode(message.subarray(42 + i * 32, 74 + i * 32)),
    );
  }
  const payerSig = ed25519.sign(message, seed);
  seed.fill(0);
  const signedTransaction = Buffer.concat([message, payerSig]);
  const signature = bs58.encode(payerSig);
  const balances = keys.map(() => 5000000);
  const meta = {
    fee: 5000,
    err: null,
    status: { Ok: null },
    loadedAddresses: { writable: [], readonly: [] },
    preBalances: [...balances],
    postBalances: [...balances],
    preTokenBalances: [],
    postTokenBalances: [],
    innerInstructions: [{ index: 1, instructions: [] }],
  };
  meta.postBalances[0] -= meta.fee;
  for (const [account, owner, mint, decimals, change] of [
    [source, authority, inputMint, inputDecimals, -BigInt(amountIn)],
    [destination, authority, outputMint, outputDecimals, out],
    [inputVault, vaultOwner, inputMint, inputDecimals, BigInt(amountIn)],
    [outputVault, vaultOwner, outputMint, outputDecimals, -out],
  ]) {
    const accountIndex = index(account);
    const entry = (raw) => ({
      accountIndex,
      mint,
      owner,
      programId: token,
      uiTokenAmount: { amount: String(raw), decimals, uiAmount: null },
    });
    const initial = mint === wsol ? 1200000n : 9007199254740993n;
    meta.preTokenBalances.push(entry(initial));
    meta.postTokenBalances.unshift(entry(initial + change));
    if (mint === wsol) meta.postBalances[accountIndex] += Number(change);
  }
  const add = (program, stackHeight, accounts, data) =>
    meta.innerInstructions[0].instructions.push({
      programIdIndex: index(program),
      stackHeight,
      accounts: accounts.map(index),
      data: bs58.encode(Uint8Array.from(data)),
    });
  add(ray, 2, accounts, swap);
  add(
    token,
    3,
    [source, inputMint, inputVault, authority],
    [12, ...u64(amountIn), inputDecimals],
  );
  add(
    token,
    3,
    [outputVault, outputMint, destination, vaultOwner],
    [12, ...u64(out), outputDecimals],
  );
  const record = {
    version: 1,
    slot: 998,
    transaction: [signedTransaction.toString("base64"), "base64"],
    meta,
  };
  const results = { getGenesisHash: genesis, getTransaction: record };
  const calls = [];
  const options = {
    signedTransaction,
    signature,
    feePayer,
    authority,
    pool,
    inputMint,
    outputMint,
    source,
    destination,
    inputVault,
    outputVault,
    inputDecimals,
    outputDecimals,
    amountIn,
    minimumAmountOut,
    maxFeeLamports: "5000",
    fetch: async (url, request) => {
      const { method, id, params } = JSON.parse(request.body);
      assert.equal(url, "https://api.devnet.solana.com");
      assert.equal(request.redirect, "error");
      assert.equal(request.credentials, "omit");
      assert.ok(Object.hasOwn(results, method));
      assert.deepEqual(
        params,
        method === "getGenesisHash"
          ? []
          : [
              signature,
              {
                commitment: "finalized",
                encoding: "base64",
                maxSupportedTransactionVersion: 1,
              },
            ],
      );
      calls.push(method);
      return Response.json({ jsonrpc: "2.0", id, result: results[method] });
    },
  };
  return { options, results, record, meta, calls, proof };
}

test("settles V1 devnet CPMM in both directions at or above floor with exact fee cap", async () => {
  for (const reverse of [false, true]) {
    const { options, calls } = fixture({
      reverse,
      out: reverse ? 12000n : 13000n,
    });
    const { signedTransaction, fetch, maxFeeLamports, ...expected } = options;
    const actual = await verify(options);
    assert.deepEqual(actual, {
      kind: "raydium-swap",
      network: "devnet",
      ...expected,
      slot: 998,
      fee: 5000,
      amountOut: reverse ? "12000" : "13000",
    });
    assert.ok(Object.isFrozen(actual));
    assert.deepEqual(calls, ["getGenesisHash", "getTransaction"]);
  }
});

test("wrong cluster and pending finalized records fail closed without retries", async () => {
  const { options, results, calls } = fixture();
  results.getGenesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
  await assert.rejects(verify(options), /network/);
  assert.deepEqual(calls, ["getGenesisHash"]);
  results.getGenesisHash = genesis;
  results.getTransaction = null;
  await assert.rejects(verify(options), { code: "QAVVI_NOT_FINALIZED" });
  assert.deepEqual(calls, [
    "getGenesisHash",
    "getGenesisHash",
    "getTransaction",
  ]);
});

test("rejects bad payer signatures, missing or changed terms, and excess fees", async () => {
  const { options, calls } = fixture();
  const wrong = bs58.encode(randomBytes(32));
  const tampered = Buffer.from(options.signedTransaction);
  tampered[8] ^= 1;
  for (const patch of [
    { signedTransaction: tampered },
    { signedTransaction: tampered.subarray(0, -1) },
    { signature: bs58.encode(randomBytes(64)) },
    { feePayer: wrong },
    { authority: wrong },
    { pool: wrong },
    { inputMint: wrong },
    { outputMint: wrong },
    { source: wrong },
    { destination: wrong },
    { inputVault: wrong },
    { outputVault: wrong },
    { inputDecimals: 6 },
    { outputDecimals: 256 },
    { amountIn: "999999" },
    { minimumAmountOut: "1" },
    { maxFeeLamports: undefined },
    { maxFeeLamports: "00" },
    { network: "mainnet" },
  ])
    await assert.rejects(verify({ ...options, ...patch }));
  assert.deepEqual(calls, []);
  await assert.rejects(verify({ ...options, maxFeeLamports: "4999" }), /fee/);
  await assert.rejects(verify({ ...options, outputDecimals: 5 }), /token/);
});

test("rejects malformed or different Vector envelopes even with matching payer signatures", async () => {
  for (const mutate of [
    ({ prefix }) => (prefix[0] = 128),
    ({ prefix }) => (prefix[1] = 2),
    ({ prefix }) => (prefix[3] = 7),
    ({ prefix }) => (prefix[4] = 15),
    ({ prefix }) => (prefix[40] = 3),
    ({ table }) => (table[1] = table[2]),
    ({ table }) => (table[12] = randomBytes(32)),
    ({ configValues }) => configValues.fill(0),
    ({ headers }) => headers[2]--,
    ({ headers }) => headers[4]--,
    ({ advance }) => advance[0]++,
    ({ advance }) => (advance[2] = 1),
    ({ advance }) => advance.fill(255, 3, 11),
    ({ advance }) => advance.fill(0, 11),
    ({ pass }) => pass[0]++,
    ({ pass }) => pass[2]++,
    ({ pass }) => pass[3]++,
    ({ pass }) => (pass[18] = 1),
    ({ pass }) => (pass[19] = 2),
    ({ pass }) => (pass[23] ^= 1),
    ({ pass }) => pass[31]++,
    ({ pass }) => pass[39]++,
  ]) {
    const { options, calls } = fixture({ mutate });
    await assert.rejects(verify(options), undefined, String(mutate));
    assert.deepEqual(calls, []);
  }
});

test("requires the exact finalized V1 bytes and successful unexpired execution", async () => {
  const { record, options, results } = fixture();
  for (const patch of [
    { version: 0 },
    { version: "1" },
    { slot: 1001 },
    { slot: -1 },
    { meta: null },
    { transaction: [record.transaction[0].slice(4), "base64"] },
    { transaction: [record.transaction[0], "base58"] },
    { meta: { ...record.meta, err: { InstructionError: [0, 1] } } },
    { meta: { ...record.meta, error: { message: "failed" } } },
    { meta: { ...record.meta, error: null } },
    { meta: { ...record.meta, status: { Err: {} } } },
    {
      meta: {
        ...record.meta,
        loadedAddresses: { writable: [pool], readonly: [] },
      },
    },
  ]) {
    results.getTransaction = { ...record, ...patch };
    await assert.rejects(verify(options));
  }
  const pending = verify(options);
  options.signedTransaction.fill(0);
  results.getTransaction = record;
  assert.equal((await pending).amountOut, "13000");
});

test("V1 settlement binds the RPC identity and position to a single result", async () => {
  const { record, results, options, calls } = fixture();
  const baseline = await verify(options);
  const labels = { transactionId: options.signature, signature: options.signature };
  for (const transactionIndex of [null, 0, 31]) {
    results.getTransaction = { ...record, ...labels, transactionIndex };
    assert.deepEqual(await verify(options), baseline);
  }
  const invalid = [
    { transactionId: pool },
    { signature: pool },
    { transactionIndex: "0" },
    { transactionIndex: -1 },
    { transactionIndex: 1.5 },
    { result: record },
    { jsonrpc: "2.0" },
    { error: null },
    { meta: { ...record.meta, rewards: [{}] } },
    { meta: { ...record.meta, loadedAddresses: { writable: [], readonly: [], extra: [] } } },
  ];
  for (const patch of invalid) {
    results.getTransaction = { ...record, ...labels, ...patch };
    await assert.rejects(verify(options));
  }
  assert.equal(calls.length, 2 * (4 + invalid.length));
});

test("V1 swaps enforce separate signed limits for compute and loaded account bytes", async () => {
  const limit = 432100;
  const byteLimit = 1_234_567;
  const { options, meta } = fixture({
    mutate: ({ configValues }) => {
      configValues.writeUInt32LE(limit, 0);
      configValues.writeUInt32LE(byteLimit, 4);
    },
  });
  const baseline = await verify(options);
  for (const size of [null, 0, byteLimit]) {
    meta.loadedAccountsDataSize = size;
    assert.deepEqual(await verify(options), baseline);
  }
  for (const size of [byteLimit + 1, String(byteLimit)]) {
    meta.loadedAccountsDataSize = size;
    await assert.rejects(verify(options), /account data/);
  }
  delete meta.loadedAccountsDataSize;
  for (const units of [null, 0, 1, limit]) {
    meta.computeUnitsConsumed = units;
    assert.deepEqual(await verify(options), baseline);
  }
  for (const units of [limit + 1, String(limit), false, {}]) {
    meta.computeUnitsConsumed = units;
    await assert.rejects(verify(options), /compute/);
  }
});

test("the combined Vector verifier also rejects conflicting execution evidence", async () => {
  const { proof, options, record, calls } = fixture({ integrate: true });
  const { signedTransaction, fetch } = options;
  const check = () => verifyDevnetPqSwap({ proof, signedTransaction, fetch });
  record.meta.computeUnitsConsumed = 600001;
  await assert.rejects(check, /compute/);
  record.meta.computeUnitsConsumed = 600000;
  record.signature = "untrusted label";
  await assert.rejects(check, /label/);
  record.signature = options.signature;
  assert.equal((await check()).amountOut, "13000");
  assert.equal(calls.length, 6);
});

test("rejects incomplete, substituted and extra inner calls, even with matching net balances", async () => {
  const { record, options, meta } = fixture();
  for (const mutate of [
    (g) => (g[0].index = 0),
    (g) => g[0].instructions.pop(),
    (g) => g[0].instructions.push(g[0].instructions[1]),
    (g) => g.push(g[0]),
    (g) => g[0].instructions.reverse(),
    ...[0, 1, 2].flatMap((i) => [
      (g) => g[0].instructions[i].programIdIndex++,
      (g) => g[0].instructions[i].stackHeight++,
      (g) => g[0].instructions[i].accounts[0]++,
      (g) => (g[0].instructions[i].data += "1"),
    ]),
  ]) {
    record.meta = structuredClone(meta);
    mutate(record.meta.innerInstructions);
    await assert.rejects(verify(options), /token/);
  }
});

test("validates trader, vault, mint, SOL reserve, token units and all lamport deltas", async () => {
  const { record, options, meta } = fixture();
  // Unsafe numeric tokens stop at the RPC boundary before swap validation.
  record.meta = structuredClone(meta);
  record.meta.postBalances[11] = 2 ** 53;
  await assert.rejects(verify(options), {
    message: "Could not verify the Solana RPC record.",
  });
  for (const mutate of [
    (m) => m.preBalances[0]++,
    (m) => m.postBalances[6]++,
    (m) => m.postBalances[14]++,
    (m) => (m.preBalances[3] = 1000000),
    (m) => m.postTokenBalances.pop(),
    (m) =>
      (m.preTokenBalances[1].accountIndex = m.preTokenBalances[0].accountIndex),
    (m) => (m.postTokenBalances[2].owner = vaultOwner),
    (m) => (m.preTokenBalances[1].mint = wsol),
    (m) => (m.postTokenBalances[0].programId = vector),
    (m) => (m.postTokenBalances[0].uiTokenAmount.decimals = 9),
    (m) => (m.postTokenBalances[2].uiTokenAmount.amount = "000"),
    (m) => (m.preTokenBalances[2].uiTokenAmount.amount = String(1n << 64n)),
    ...[0, 1, 2, 3].map(
      (i) => (m) => (m.postTokenBalances[i].uiTokenAmount.amount = "10"),
    ),
  ]) {
    record.meta = structuredClone(meta);
    mutate(record.meta);
    await assert.rejects(verify(options), /token/);
  }
  await assert.rejects(verify(fixture({ out: 11999n }).options), /token/);
});

test("settles a V1 transaction built with the Kit Vector planner and a fresh ML-DSA-44 key", async () => {
  const { options } = fixture({ integrate: true });
  const result = await verify(options);
  assert.equal(result.authority, options.authority);
  assert.equal(result.amountOut, "13000");
});

test("public inspection and settlement verify authorization and reject proof or wire changes before RPC", async () => {
  for (const reverse of [true, false]) {
    const { options, proof, calls } = fixture({ integrate: true, reverse });
    const { signedTransaction, fetch } = options;
    assert.equal(signedTransaction.length, 3112);
    const checked = inspectDevnetPqSwap({ proof, signedTransaction });
    assert.equal(checked.signature, options.signature);
    assert.equal(checked.authority, options.authority);
    assert.equal(checked.scheme, "ML-DSA-44");
    const argumentsFor = (candidate = proof, bytes = signedTransaction) => ({
      proof: candidate,
      signedTransaction: bytes,
      fetch,
    });
    for (const patch of [
      { nonce: randomBytes(32).toString("base64") },
      { publicKey: randomBytes(1312).toString("base64") },
      { blockhash: bs58.encode(randomBytes(32)) },
      { validUntil: proof.validUntil + 1 },
      { feePayer: bs58.encode(randomBytes(32)) },
      { policy: { ...proof.policy, minAmountOut: "1" } },
      { policy: { ...proof.policy, maxAmountIn: "1" } },
    ]) {
      const input = argumentsFor({ ...proof, ...patch });
      assert.throws(() => inspectDevnetPqSwap(input));
      await assert.rejects(verifyDevnetPqSwap(input));
    }
    for (const offset of [0, 4, 8, 600, 3002, 3111]) {
      const bad = Buffer.from(signedTransaction);
      bad[offset] ^= 1;
      await assert.rejects(verifyDevnetPqSwap(argumentsFor(proof, bad)));
    }
    assert.deepEqual(calls, []);
    const settled = await verifyDevnetPqSwap(argumentsFor());
    assert.equal(settled.hardwareVerified, false);
    assert.equal(settled.amountOut, "13000");
    assert.equal(settled.signature, checked.signature);
    assert.deepEqual(calls, ["getGenesisHash", "getTransaction"]);
  }
});

test("the optional hardware verifier must accept this exact inner swap and challenge", async (t) => {
  const { proof, options, calls } = fixture({ integrate: true });
  const { signedTransaction, fetch } = options;
  const { message } = inspectDevnetPqSwap({ proof, signedTransaction });
  // A local stand-in for attestation transport. No real quote or wallet.
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    walletPolicy: true,
    attest: (data) => data,
  });
  t.after(() => worker.close());
  const workerPin = worker.fingerprint;
  const verifyHardware = ({ quote, reportData }) =>
    Buffer.from(quote).equals(reportData);
  const challenge = randomBytes(32).toString("hex");
  async function reviewFor(bytes) {
    const base = {
      message: bytes,
      policy: proof.policy,
      challenge,
      workerPin,
      verifyHardware,
    };
    const opening = await reviewSolanaTransaction({
      ...base,
      transport: worker,
      walletPolicy: true,
    });
    return createSolanaReview({ ...base, ...opening });
  }
  const review = await reviewFor(message);
  const hardwareReview = {
    review,
    workerPin,
    expectedChallenge: challenge,
    verifyHardware,
  };
  const check = (patch) =>
    verifyDevnetPqSwap({
      proof,
      signedTransaction,
      fetch,
      hardwareReview: { ...hardwareReview, ...patch },
    });
  await assert.rejects(
    check({ expectedChallenge: randomBytes(32).toString("hex") }),
  );
  await assert.rejects(check({ verifyHardware: () => false }));
  const different = createSwapMessage({
    ...proof.policy,
    amountIn: proof.policy.maxAmountIn,
    minimumAmountOut: proof.policy.minAmountOut,
    recentBlockhash: bs58.encode(randomBytes(32)),
  });
  await assert.rejects(check({ review: await reviewFor(different) }));
  assert.deepEqual(calls, []);
  await t.test(
    "match a saved swap only against the independent application record",
    async () => {
      const swap = readSwap({
        proof,
        signedTransaction: Buffer.from(signedTransaction).toString("base64"),
      });
      const record = {
        signature: options.signature,
        challenge,
        reviewId: review.capsule.evidence.receipt.id,
      };
      const trust = { workerPin, verifyHardware };
      const bundle = { swap, review, record };
      const local = await matchSwap(bundle, trust, false, fetch);
      assert.equal(local.innerSwapMatches, true);
      assert.equal(local.settlementChecked, false);
      assert.equal(local.preSigningOrderProven, false);
      assert.equal(local.authorizesSigning, false);
      for (const field of ["signature", "reviewId", "challenge"]) {
        await assert.rejects(
          matchSwap(
            { ...bundle, record: { ...record, [field]: "0".repeat(64) } },
            trust,
            true,
            fetch,
          ),
        );
      }
      const other = await reviewFor(different);
      const wrong = {
        ...bundle,
        review: other,
        record: { ...record, reviewId: other.capsule.evidence.receipt.id },
      };
      for (const settlement of [false, true]) {
        await assert.rejects(matchSwap(wrong, trust, settlement, fetch));
        await assert.rejects(
          matchSwap(
            bundle,
            { ...trust, verifyHardware: () => false },
            settlement,
            fetch,
          ),
        );
        await assert.rejects(
          matchSwap(
            { ...bundle, review: { ...review, opening: "a".repeat(64) } },
            trust,
            settlement,
            fetch,
          ),
        );
        await assert.rejects(
          matchSwap(
            {
              ...bundle,
              review: {
                ...review,
                policy: { ...review.policy, minAmountOut: "1" },
              },
            },
            trust,
            settlement,
            fetch,
          ),
        );
      }
      assert.deepEqual(calls, []);
      const finalized = await matchSwap(bundle, trust, true, fetch);
      assert.equal(finalized.settlementChecked, true);
      assert.equal(finalized.innerSwapMatches, true);
      assert.deepEqual(calls, ["getGenesisHash", "getTransaction"]);
    },
  );
  const settled = await check({});
  assert.equal(settled.hardwareVerified, true);
  assert.equal(settled.amountOut, "13000");
});

test("swap match separates fresh rechecks from saved evidence and rejects noncanonical files", () => {
  const saved = ["swap", "review", "record"];
  assert.deepEqual(parseMatch(["--recheck-published"]), {
    recheck: true,
    settlement: false,
  });
  assert.equal(parseMatch(saved).settlement, false);
  assert.equal(
    parseMatch([...saved, "--passphrase-file", "pass", "--settlement"])
      .settlement,
    true,
  );
  for (const args of [
    [],
    ["--settlement"],
    ["--recheck-published", ...saved],
    [...saved, "--settlement", "--settlement"],
    [...saved, "--passphrase-file"],
    [...saved, "--tdx", "other"],
  ]) {
    assert.throws(() => parseMatch(args));
  }
  const encoded = Buffer.alloc(3112).toString("base64");
  assert.throws(() =>
    readSwap({ proof: {}, signedTransaction: encoded, review: {} }),
  );
  assert.throws(() =>
    readSwap({ proof: {}, signedTransaction: encoded.slice(0, -3) + "B==" }),
  );
});
