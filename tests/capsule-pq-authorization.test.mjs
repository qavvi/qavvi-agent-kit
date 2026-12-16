import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { prepareDevnetVectorSwap } from "../examples/solana/authorize-swap.mjs";
import {
  attachDevnetFeeSignature,
  authorizeDevnetPqSwap,
  deriveDevnetVector,
  inspectDevnetPqSwap,
} from "../src/capsules/pq-swap.js";
import { quoteDevnetSwap } from "../src/capsules/quote.js";
import { createSolanaReview } from "../src/capsules/review.js";
import {
  createSolanaWorker,
  reviewSolanaTransaction,
} from "../src/capsules/solana.js";
import {
  TOKEN_PROGRAM_ID,
  associatedTokenAddress,
} from "../src/capsules/token.js";

// Public deployment addresses, synthetic account state and throwaway keys.
// The local attestation stub exercises the report-data binding only.
const genesis = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const loader = "BPFLoaderUpgradeab1e11111111111111111111111";
const vector = "74mXFW7BSAAwc6zQC2uYKuDcWnz17HHXMWqLnEeg9BJv";
const release = "4QGrtQkj1ofFfNGZzFSsMXUZBXeXWpQepgx4AANhCLQS";
const raydium = "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb";
const pool = "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi";
const ammConfig = "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy";
const oracle = "CvAn1Ux7rgyNt5WJSZ7GSHm8h8LpJ9kZBxZ6qh1m3tM";
const vaultOwner = "CXniRufdq5xL8t8jZAPxsPZDpuudwuJSPWnbcD5Y5Nxq";
const vault0 = "27BrJmur5Yyr3sdy3tahMEgmxHHfL37rZrbgG6UVDLWj";
const vault1 = "8DqEa86tbnLEg77DbkK59aEwobuGG9oDg7A3gZbq8yYd";
const wsol = "So11111111111111111111111111111111111111112";
const usdc = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
const blockhash = bs58.encode(Buffer.alloc(32, 77));

function market(sender) {
  const records = new Map();
  function alloc(address, owner, size) {
    const data = Buffer.alloc(size);
    records.set(address, { data, owner, executable: false });
    return data;
  }
  const state = alloc(pool, raydium, 637);
  state.set([247, 237, 227, 245, 215, 195, 222, 70]);
  for (const [offset, key] of [
    [8, ammConfig],
    [72, vault0],
    [104, vault1],
    [168, wsol],
    [200, usdc],
    [232, TOKEN_PROGRAM_ID],
    [264, TOKEN_PROGRAM_ID],
    [296, oracle],
  ])
    state.set(bs58.decode(key), offset);
  state.set([255, 0, 9, 9, 6], 328);
  const cfg = alloc(ammConfig, raydium, 236);
  cfg.set([218, 244, 33, 104, 203, 203, 43, 111, 253]);
  cfg.writeBigUInt64LE(2500n, 12);
  const observation = alloc(oracle, raydium, 4075);
  observation.set([122, 174, 197, 53, 129, 9, 165, 132]);
  observation.set(bs58.decode(pool), 11);
  for (const [mint, decimals, vault, reserve] of [
    [wsol, 9, vault0, 1_000_000_000n],
    [usdc, 6, vault1, 2_000_000_000n],
  ]) {
    alloc(mint, TOKEN_PROGRAM_ID, 82).set([decimals, 1], 44);
    for (const [key, owner, amount] of [
      [vault, vaultOwner, reserve],
      [associatedTokenAddress(sender, mint), sender, 1_000_000n],
    ]) {
      const data = alloc(key, TOKEN_PROGRAM_ID, 165);
      data.set(bs58.decode(mint));
      data.set(bs58.decode(owner), 32);
      data.writeBigUInt64LE(amount, 64);
      data[108] = 1;
      if (mint === wsol) {
        data[109] = 1;
        data.writeBigUInt64LE(2039280n, 113);
      }
    }
  }
  const connection = {
    getGenesisHash: () => genesis,
    getMultipleAccountsInfoAndContext(keys) {
      return {
        context: { slot: 101 },
        value: keys.map((k) => records.get(k.toBase58())),
      };
    },
    getLatestBlockhashAndContext: () => ({
      context: { slot: 101 },
      value: { blockhash, lastValidBlockHeight: 999 },
    }),
    isBlockhashValid: () => ({ context: { slot: 101 }, value: true }),
  };
  return { records, connection };
}

function vectorRpc(publicKey, sender, events) {
  const program = Buffer.alloc(36);
  program.writeUInt32LE(2);
  program.set(bs58.decode(release), 4);
  const deployment = Buffer.alloc(12);
  deployment.writeUInt32LE(3);
  deployment.writeBigUInt64LE(522350558n, 4);
  const state = Buffer.alloc(21932);
  state.set(randomBytes(32));
  state.set(createHash("sha256").update(publicKey).digest(), 32);
  state[72] = 5;
  state.set(publicKey, 76);
  const status = { genesis, slot: 102 };
  const account = (owner, data, executable = false) => ({
    owner,
    executable,
    data: [data.toString("base64"), "base64"],
  });
  async function fetch(url, options) {
    assert.equal(url, "https://api.devnet.solana.com");
    const { method, params, id } = JSON.parse(options.body);
    let result;
    const context = { slot: status.slot };
    switch (method) {
      case "getGenesisHash":
        result = status.genesis;
        break;
      case "getMultipleAccounts":
        events.push("state");
        assert.deepEqual(params[0], [vector, sender]);
        assert.equal(params[1].commitment, "confirmed");
        result = {
          context,
          value: [account(loader, program, true), account(vector, state)],
        };
        break;
      case "getAccountInfo":
        assert.equal(params[0], release);
        assert.deepEqual(params[1].dataSlice, { offset: 0, length: 12 });
        result = { context, value: account(loader, deployment) };
        break;
      default:
        assert.fail("Unexpected RPC operation");
    }
    return Response.json({ jsonrpc: "2.0", id, result });
  }
  return { fetch, program, deployment, state, status };
}

async function fixture(t, reverse = false, targetAmountOut) {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("External requests disabled"),
  );
  const { publicKey, secretKey } = ml_dsa44.keygen(randomBytes(32));
  const payerSeed = randomBytes(32);
  const feePayer = bs58.encode(ed25519.getPublicKey(payerSeed));
  const sender = deriveDevnetVector(publicKey);
  const events = [];
  const { records, connection } = market(sender);
  const rpc = vectorRpc(publicKey, sender, events);
  const newQuote = (patch = {}) =>
    quoteDevnetSwap({
      connection,
      sender,
      pool,
      ammConfig,
      inputMint: reverse ? usdc : wsol,
      outputMint: reverse ? wsol : usdc,
      inputDecimals: reverse ? 6 : 9,
      outputDecimals: reverse ? 9 : 6,
      amountIn: "100000",
      slippageBps: 50,
      ...patch,
    });
  const quote = await newQuote({ targetAmountOut });
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    walletPolicy: true,
    attest: (data) => data,
  });
  t.after(() => {
    worker.close();
    secretKey.fill(0);
    payerSeed.fill(0);
  });
  const expectedChallenge = randomBytes(32).toString("hex");
  const workerPin = worker.fingerprint;
  const verifyHardware = ({ quote, reportData }) =>
    Buffer.from(quote).equals(reportData);
  const base = {
    message: quote.message,
    policy: quote.policy,
    workerPin,
    verifyHardware,
    challenge: expectedChallenge,
  };
  const opening = await reviewSolanaTransaction({
    ...base,
    walletPolicy: true,
    transport: worker,
  });
  const review = await createSolanaReview({ ...base, ...opening });
  const claims = new Set();
  const approvals = [];
  const hooks = {};
  const options = {
    quote,
    connection,
    publicKey,
    feePayer,
    review,
    workerPin,
    expectedChallenge,
    verifyHardware(input) {
      events.push("attest");
      return verifyHardware(input);
    },
    fetch: rpc.fetch,
    async confirm(terms) {
      events.push("confirm");
      approvals.push(terms);
      return hooks.confirm ? hooks.confirm(terms) : true;
    },
    async consume(challenge, expiresAt) {
      events.push("consume");
      assert.equal(challenge, expectedChallenge);
      assert.equal(
        expiresAt,
        Math.min(review.capsule.evidence.receipt.expiresAt, quote.expiresAt),
      );
      if (claims.has(challenge)) return false;
      claims.add(challenge);
      return hooks.consume ? hooks.consume() : true;
    },
    async sign(payload) {
      events.push("sign");
      assert.ok(claims.has(expectedChallenge));
      assert.equal(payload.length, 39);
      assert.equal(Buffer.from(payload.subarray(0, 7)).toString(), "vector:");
      return hooks.sign ? hooks.sign() : ml_dsa44.sign(payload, secretKey);
    },
  };
  const run = (patch = {}) => authorizeDevnetPqSwap({ ...options, ...patch });
  return {
    run,
    events,
    approvals,
    claims,
    hooks,
    options,
    rpc,
    records,
    newQuote,
    payerSeed,
  };
}

for (const reverse of [false, true])
  test(
    "local Capsule authorizes one exact " +
      (reverse ? "USDC to WSOL" : "WSOL to USDC") +
      " swap",
    async (t) => {
      const { run, events, approvals, options, payerSeed, rpc } = await fixture(
        t,
        reverse,
      );
      const { quote, review, feePayer } = options;
      const { proof, message, terms, expiresAt } = await run();
      assert.deepEqual(events, [
        "attest",
        "state",
        "confirm",
        "state",
        "consume",
        "sign",
      ]);
      assert.ok(Object.isFrozen(approvals[0]));
      assert.deepEqual(approvals, [
        {
          ...terms,
          expiresAt,
          network: "devnet",
          scheme: "ML-DSA-44",
          validUntil: 191,
          reviewId: review.capsule.evidence.receipt.id,
        },
      ]);
      assert.equal(terms.feePayer, feePayer);
      assert.equal(terms.authority, quote.swap.sender);
      assert.equal(terms.inputMint, reverse ? usdc : wsol);
      assert.equal(terms.outputMint, reverse ? wsol : usdc);
      assert.equal(terms.amountIn, "100000");
      assert.equal(terms.minimumAmountOut, reverse ? "49623" : "198483");
      assert.deepEqual(proof.policy, quote.policy);
      assert.equal(proof.nonce, rpc.state.subarray(0, 32).toString("base64"));
      assert.equal(proof.validUntil, 191);
      const signature = ed25519.sign(message, payerSeed);
      const signedTransaction = attachDevnetFeeSignature({
        feePayer,
        message,
        signature,
      });
      const inspected = inspectDevnetPqSwap({ proof, signedTransaction });
      assert.deepEqual(inspected.message, quote.message);
      assert.equal(inspected.signature, bs58.encode(signature));
      await assert.rejects(run(), /fresh quote/);
      assert.equal(events.filter((e) => e === "sign").length, 1);
    },
  );

test("the Wallet Standard example stops below target before issuing a challenge", async (t) => {
  const { options } = await fixture(t);
  const chains = ["solana:devnet"];
  const feature = "solana:signTransaction";
  const account = {
    address: options.feePayer,
    publicKey: bs58.decode(options.feePayer),
    chains,
    features: [feature],
  };
  const unexpected = () => assert.fail("Review or signing must not start.");
  const wallet = {
    version: "1.0.0",
    accounts: [account],
    chains,
    features: {
      [feature]: {
        version: "1.0.0",
        supportedTransactionVersions: [1],
        signTransaction: unexpected,
      },
    },
  };
  const pin = "01".repeat(48);
  await assert.rejects(
    prepareDevnetVectorSwap({
      wallet,
      account,
      connection: options.connection,
      publicKey: options.publicKey,
      amountIn: "100000",
      targetAmountOut: "199481",
      measurements: {
        mrTd: pin,
        rtMr0: pin,
        rtMr1: pin,
        rtMr2: pin,
        rtMr3: pin,
      },
      store: { issue: unexpected, consume: unexpected },
      confirmDisclosure: () => true,
      confirmSwap: unexpected,
      signMlDsa: unexpected,
    }),
    { code: "QAVVI_TARGET_NOT_MET" },
  );
});

test("a reverse swap binds the target to the Capsule, ML-DSA approval and signed transaction", async (t) => {
  // Expected 49872. The 49623 slippage floor alone would allow less.
  const target = "49800";
  const { run, newQuote, events, approvals, options, payerSeed } =
    await fixture(t, true, target);
  await assert.rejects(run({ quote: await newQuote() }));
  assert.ok(!events.includes("confirm") && !events.includes("sign"));
  const { proof, message } = await run();
  assert.equal(approvals[0].minimumAmountOut, target);
  const signedTransaction = attachDevnetFeeSignature({
    feePayer: options.feePayer,
    message,
    signature: ed25519.sign(message, payerSeed),
  });
  const checked = inspectDevnetPqSwap({ proof, signedTransaction });
  assert.equal(checked.minimumAmountOut, target);
  const changed = structuredClone(proof);
  changed.policy.minAmountOut = "49799";
  assert.throws(() =>
    inspectDevnetPqSwap({ proof: changed, signedTransaction }),
  );
});

test("missing, mismatched or altered TDX evidence and changed intent fail before Vector or signer access", async (t) => {
  const { run, events, options, newQuote } = await fixture(t);
  const corrupted = structuredClone(options.review);
  corrupted.capsule.attestation.quote = Buffer.alloc(64).toString("base64");
  const wrongModel = structuredClone(options.review);
  wrongModel.capsule.evidence.manifest.model = "qavvi/solana-tdx-v1";
  const altered = structuredClone(options.review);
  altered.policy.minAmountOut = "1";
  for (const patch of [
    { review: undefined },
    { review: corrupted },
    { review: altered },
    { review: wrongModel },
    { workerPin: "0".repeat(64) },
    { expectedChallenge: "0".repeat(64) },
    { verifyHardware: undefined },
    { verifyHardware: async () => false },
    { quote: await newQuote({ amountIn: "99999" }) },
    { quote: { ...options.quote } },
    { publicKey: randomBytes(1312) },
    { confirm: undefined },
    { consume: undefined },
    { sign: undefined },
  ])
    await assert.rejects(run(patch));
  assert.ok(events.every((e) => e === "attest"));
});

test("unexpected deployment, registration, genesis and slots fail before approval", async (t) => {
  const { run, events, rpc } = await fixture(t);
  for (const [buf, offset] of [
    [rpc.deployment, 4],
    [rpc.program, 4],
    [rpc.state, 32],
    [rpc.state, 72],
    [rpc.state, 76],
  ]) {
    buf[offset] ^= 1;
    await assert.rejects(run(), /deployment|key/);
    buf[offset] ^= 1;
  }
  rpc.status.genesis = "other";
  await assert.rejects(run(), /Devnet/);
  rpc.status.genesis = genesis;
  for (const slot of [100, 191]) {
    rpc.status.slot = slot;
    await assert.rejects(run(), /slot|Stale/);
  }
  assert.ok(!events.includes("confirm"));
  assert.ok(!events.includes("sign"));
});

test("a declined or non-boolean confirmation never consumes a review or calls the signer", async (t) => {
  const { run, events, hooks } = await fixture(t);
  for (const result of [false, 1, undefined]) {
    hooks.confirm = () => result;
    await assert.rejects(run(), /declined/);
  }
  assert.ok(events.includes("confirm"));
  assert.ok(!events.includes("consume"));
  assert.ok(!events.includes("sign"));
});

test("pool movement, changed nonce, expired slot or changed quote during confirmation prevent signing", async (t) => {
  const { run, hooks, records, rpc, options, events } = await fixture(t);
  const vault = records.get(vault1).data;
  const before = vault.readBigUInt64LE(64);
  hooks.confirm = () => {
    vault.writeBigUInt64LE(1n, 64);
    return true;
  };
  await assert.rejects(run(), /too small|minimum/);
  vault.writeBigUInt64LE(before, 64);
  hooks.confirm = () => {
    rpc.state[0] ^= 1;
    return true;
  };
  await assert.rejects(run(), /nonce/);
  hooks.confirm = () => {
    rpc.status.slot = 191;
    return true;
  };
  await assert.rejects(run(), /expired/);
  rpc.status.slot = 102;
  hooks.confirm = () => {
    options.quote.message[8] ^= 1;
    return true;
  };
  await assert.rejects(run(), /modified/);
  assert.ok(!events.includes("consume"));
  assert.ok(!events.includes("sign"));
});

test("refusing challenge consumption burns that quote and never requests a signature", async (t) => {
  const { run, events, hooks } = await fixture(t);
  hooks.consume = () => false;
  await assert.rejects(run(), /already used/);
  await assert.rejects(run(), /fresh quote/);
  assert.equal(events.filter((e) => e === "consume").length, 1);
  assert.ok(!events.includes("sign"));
});

test("a challenge shared by two identical but separately issued quotes authorizes only once", async (t) => {
  // Pin the clock so that both quotes have the same expiry, as in two
  // tabs sharing the same underlying blockhash, review and challenge store.
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { run, events, newQuote, options } = await fixture(t);
  const clone = await newQuote();
  assert.notEqual(clone, options.quote);
  assert.deepEqual(clone.message, options.quote.message);
  await run();
  await assert.rejects(run({ quote: clone }), /already used/);
  assert.equal(events.filter((e) => e === "sign").length, 1);
});

test("a race to claim the same quote reaches only one signature callback", async (t) => {
  const { run, events } = await fixture(t);
  const results = await Promise.allSettled([run(), run()]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(events.filter((e) => e === "consume").length, 1);
  assert.equal(events.filter((e) => e === "sign").length, 1);
});

test("expiry during challenge consumption prevents authorization even after approval", async (t) => {
  const { run, options, hooks, events } = await fixture(t);
  hooks.consume = () => {
    t.mock.method(Date, "now", () => options.quote.expiresAt);
    return true;
  };
  await assert.rejects(run(), /Expired/);
  assert.ok(events.includes("consume"));
  assert.ok(!events.includes("sign"));
});

test("an invalid ML-DSA signature produces no envelope and cannot be retried", async (t) => {
  const { run, hooks, events } = await fixture(t);
  hooks.sign = () => Buffer.alloc(2420);
  await assert.rejects(run(), /ML-DSA-44/);
  await assert.rejects(run(), /fresh quote/);
  assert.equal(events.filter((e) => e === "sign").length, 1);
});

test("invalid or overlapping fee payers fail before prompting, consuming or signing", async (t) => {
  const { run, events, options } = await fixture(t);
  const identity = bs58.encode(Buffer.concat([Buffer.of(1), Buffer.alloc(31)]));
  await assert.rejects(run({ feePayer: identity }), /Invalid fee payer/);
  await assert.rejects(
    run({ feePayer: options.quote.swap.sender }),
    /owner or fee/,
  );
  // Each of these also passes the prime-order Ed25519 check.
  for (const feePayer of [usdc, TOKEN_PROGRAM_ID, vector, raydium])
    await assert.rejects(run({ feePayer }), /cannot participate/);
  assert.ok(!events.some((e) => ["confirm", "consume", "sign"].includes(e)));
});

test("the signed approval window must already be usable and still fresh", async (t) => {
  const { run, events, options } = await fixture(t);
  const { issuedAt, expiresAt } = options.review.capsule.evidence.receipt;
  let now = issuedAt - 15001;
  t.mock.method(Date, "now", () => now);
  await assert.rejects(run(), /approval window/);
  now = expiresAt;
  await assert.rejects(run(), /Expired/);
  assert.ok(!events.some((e) => ["confirm", "consume", "sign"].includes(e)));
});
