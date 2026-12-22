import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  associatedTokenAddress,
  createSolanaWorker,
  createTokenTransferMessage,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { createSolanaReview } from "qavvi-agent-kit/solana/review";
import { inspectAuthorities } from "qavvi-agent-kit/solana/authorities";
import snapshot from "./fixtures/authorities/usdc.json" with { type: "json" };
import { usdcMint, usdcTerms } from "../src/capsules/usdc-terms.js";

// Exercise actual Capsule, wallet signature and settlement verification.
// Replace only hardware trust in this test module. The SDK has no caller
// override for the worker pin, verification root or transport.
const subject = new URL("../src/capsules/usdc-settlement.js", import.meta.url);
const mockTrust =
  "data:text/javascript," +
  encodeURIComponent(
    "let trust; export function set(x){trust=x} export function paymentTrust(){return trust}",
  );
const trust = await import(mockTrust);
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "./payment-trust.js" && context.parentURL === subject.href)
      return { shortCircuit: true, url: mockTrust };
    return next(name, context);
  },
});
const { verifyMainnetUsdcPayment: verify, claimMainnetUsdcPayment: claim } =
  await import(subject);
hooks.deregister();

const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const challenge = () => randomBytes(32).toString("hex");
const makeWallet = () => bs58.encode(ed25519.getPublicKey(randomBytes(32)));
const hash = () => bs58.encode(randomBytes(32));

async function fixture(
  t,
  {
    amount = "1000000",
    maxAmount = amount,
    hardware = true,
    tokenMint = mint,
    decimals = 6,
    format = "v0",
  } = {},
) {
  const signer = randomBytes(32);
  const sender = bs58.encode(ed25519.getPublicKey(signer));
  const recipient = makeWallet();
  const source = associatedTokenAddress(sender, tokenMint);
  const destination = associatedTokenAddress(recipient, tokenMint);
  const policy = {
    kind: "spl-transfer",
    genesisHash,
    sender,
    recipient,
    mint: tokenMint,
    decimals,
    maxAmount,
  };
  const message = createTokenTransferMessage({
    ...policy,
    recentBlockhash: hash(),
    format,
    amount,
  });
  const sig = ed25519.sign(message, signer);
  signer.fill(0);
  const signature = bs58.encode(sig);
  const seed = randomBytes(32);
  const worker = await createSolanaWorker({
    seed,
    ...(hardware ? { walletPolicy: true, attest: (data) => data } : { policy }),
  });
  seed.fill(0);
  const pin = {
    workerPin: worker.fingerprint,
    verifyHardware: ({ quote, reportData }) =>
      Buffer.from(quote).equals(reportData),
  };
  const input = {
    message,
    policy,
    challenge: challenge(),
    workerPin: pin.workerPin,
    verifyHardware: hardware ? pin.verifyHardware : undefined,
  };
  let review;
  try {
    const proof = await reviewSolanaTransaction({
      ...input,
      transport: worker,
      walletPolicy: hardware,
    });
    review = await createSolanaReview({ ...input, ...proof });
  } finally {
    worker.close();
  }
  trust.set(pin);
  t.after(() => trust.set(undefined));
  const options = {
    expectedMessage: message,
    expectedChallenge: input.challenge,
    expectedSignature: signature,
    sender,
    recipient,
    amount,
    maxFeeLamports: "5000",
    review: structuredClone(review),
  };
  const balance = (accountIndex, owner, value) => ({
    accountIndex,
    owner,
    mint: tokenMint,
    programId: token,
    uiTokenAmount: { amount: String(value), decimals },
  });
  const state = {
    genesisHash,
    record: {
      slot: 400000000,
      version: 0,
      transaction: [
        Buffer.concat([Buffer.of(1), sig, message]).toString("base64"),
        "base64",
      ],
      meta: {
        err: null,
        fee: 5000,
        status: { Ok: null },
        preBalances: [100000, 2039280, 2039280, 1, 1461600],
        postBalances: [95000, 2039280, 2039280, 1, 1461600],
        preTokenBalances: [
          balance(1, sender, amount),
          balance(2, recipient, 0),
        ],
        postTokenBalances: [
          balance(2, recipient, amount),
          balance(1, sender, 0),
        ],
        innerInstructions: [],
        loadedAddresses: { readonly: [], writable: [] },
      },
    },
  };
  const reads = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const { method, params, jsonrpc, id, ...rest } = JSON.parse(init.body);
    assert.equal(jsonrpc, "2.0");
    assert.deepEqual(rest, {});
    if (method === "getGenesisHash") assert.deepEqual(params, []);
    else {
      assert.equal(method, "getTransaction");
      assert.deepEqual(params, [
        signature,
        {
          encoding: "base64",
          commitment: "finalized",
          maxSupportedTransactionVersion: 0,
        },
      ]);
    }
    reads.push(method);
    return Response.json({
      jsonrpc,
      id,
      result: method === "getGenesisHash" ? state.genesisHash : state.record,
    });
  });
  const expected = {
    network: "mainnet-beta",
    hardwareVerified: true,
    signature,
    sender,
    recipient,
    source,
    destination,
    kind: "spl-transfer",
    mint,
    decimals: 6,
    amount,
    fee: 5000,
    slot: state.record.slot,
  };
  return { options, state, reads, expected, pin };
}

test("the checkout pins match the separately archived mainnet USDC mint account", () => {
  const report = inspectAuthorities(snapshot, {
    address: usdcMint,
    genesisHash,
  });
  assert.equal(report.kind, "mint");
  assert.equal(report.owner, token);
  assert.equal(report.address, mint);
  assert.equal(report.decimals, 6);
  assert.equal(report.consensusVerified, false);
});

test("fixed native USDC mint, six decimals, wallet ATAs and integer amounts above Number.MAX_SAFE_INTEGER", async (t) => {
  const { options, reads, expected } = await fixture(t, {
    amount: "9007199254740993",
  });
  assert.equal(usdcMint, mint);
  assert.equal(options.expectedMessage.length, 216);
  const result = await verify(options);
  assert(Object.isFrozen(result));
  assert.deepEqual(result, expected);
  assert.deepEqual(reads, ["getGenesisHash", "getTransaction"]);
});

test("all independent fields are mandatory, with no RPC, trust, mint or precision overrides", async (t) => {
  const { options, reads, pin } = await fixture(t);
  for (const field of Object.keys(options)) {
    const copy = { ...options };
    delete copy[field];
    await assert.rejects(verify(copy));
    await assert.rejects(verify({ ...options, [field]: undefined }));
  }
  for (const patch of [
    { workerPin: pin.workerPin },
    { verifyHardware: () => true },
    { fetch: () => {} },
    { mint },
    { decimals: 6 },
    { maxAmount: options.amount },
    { claim: () => true },
    { sender: options.recipient },
    { recipient: options.sender },
    { sender: makeWallet() },
    { recipient: makeWallet() },
    { amount: "999999" },
    { amount: "1000001" },
    { expectedSignature: bs58.encode(randomBytes(64)) },
    { expectedChallenge: challenge() },
    { expectedChallenge: "A".repeat(64) },
    { expectedChallenge: "a".repeat(63) },
    { expectedChallenge: new Uint8Array(32) },
    { review: { ...options.review, opening: challenge() } },
    { review: { ...options.review, challenge: challenge() } },
    {
      review: {
        ...options.review,
        policy: { ...options.review.policy, mint: hash() },
      },
    },
    {
      review: {
        ...options.review,
        policy: { ...options.review.policy, decimals: 9 },
      },
    },
    {
      review: {
        ...options.review,
        policy: { ...options.review.policy, genesisHash: hash() },
      },
    },
    {
      review: {
        ...options.review,
        policy: { ...options.review.policy, extra: true },
      },
    },
  ])
    await assert.rejects(verify({ ...options, ...patch }));
  for (const bad of [
    0,
    1,
    1n,
    "0",
    "1e2",
    "1.00",
    "-1",
    "01",
    " 1",
    "18446744073709551616",
  ]) {
    for (const key of ["amount", "maxFeeLamports"]) {
      await assert.rejects(verify({ ...options, [key]: bad }));
    }
  }
  const accessor = Object.defineProperty({ ...options }, "sender", {
    get() {
      return options.sender;
    },
  });
  await assert.rejects(verify(accessor));
  assert.deepEqual(reads, []);
});

test("the app must supply the exact v0 message, with ordinary Ed25519 wallets, unchanged mint and canonical accounts", async (t) => {
  const { options, reads } = await fixture(t);
  const { sender, recipient, amount, expectedChallenge, expectedMessage } =
    options;
  const args = {
    sender,
    recipient,
    amount,
    mint,
    decimals: 6,
    format: "v0",
    recentBlockhash: hash(),
  };
  const terms = (bytes, to = recipient) =>
    usdcTerms(bytes, expectedChallenge, sender, to, amount);
  const bytes = createTokenTransferMessage(args);
  assert.deepEqual(terms(bytes).message, bytes);
  await assert.rejects(
    verify({ ...options, expectedMessage: bytes }),
    /checkout/,
  );
  assert.throws(
    () => terms(createTokenTransferMessage({ ...args, amount: "999999" })),
    /exact/,
  );
  for (const to of [
    associatedTokenAddress(recipient, mint),
    bs58.encode(Uint8Array.of(1, ...new Uint8Array(31))),
    bs58.encode(new Uint8Array(32).fill(255)),
  ])
    assert.throws(() =>
      terms(createTokenTransferMessage({ ...args, recipient: to }), to),
    );
  for (const index of [
    0, 1, 3, 4, 37, 69, 101, 133, 197, 198, 200, 202, 205, 214, 215,
  ]) {
    const invalid = expectedMessage.slice();
    invalid[index] ^= 1;
    assert.throws(() => terms(invalid));
  }
  // Preserve semantics but change static key ordering and account indexes.
  const swapped = expectedMessage.slice();
  swapped.set(expectedMessage.subarray(69, 101), 37);
  swapped.set(expectedMessage.subarray(37, 69), 69);
  swapped[200] = 2;
  swapped[202] = 1;
  assert.throws(() => terms(swapped), /canonical/);
  assert.deepEqual(reads, []);
});

for (const [name, options] of [
  ["another SPL mint", { tokenMint: hash() }],
  ["a different precision", { decimals: 9 }],
  ["an excessive policy cap", { maxAmount: "1000001" }],
  ["legacy serialization", { format: "legacy" }],
  ["a software-only review", { hardware: false }],
]) {
  test("reject an authentic local review with " + name, async (t) => {
    const { options: input, reads } = await fixture(t, options);
    const callback = t.mock.fn(() => true);
    await assert.rejects(claim({ ...input, claim: callback }));
    assert.equal(callback.mock.callCount(), 0);
    assert.deepEqual(reads, []);
  });
}

test("release trust rejects an independently generated worker, and failed hardware cannot reach RPC or claim", async (t) => {
  const { options, reads, pin } = await fixture(t);
  const release = await import(subject.href + "?release");
  await assert.rejects(release.verifyMainnetUsdcPayment(options));
  trust.set({ ...pin, verifyHardware: () => false });
  const callback = t.mock.fn(() => true);
  await assert.rejects(claim({ ...options, claim: callback }));
  assert.equal(callback.mock.callCount(), 0);
  assert.deepEqual(reads, []);
});

test("wrong cluster, pending history, wrong signed bytes, changed fee, lookups or CPI never claim", async (t) => {
  const { options, state, reads } = await fixture(t);
  const callback = t.mock.fn(() => true);
  const attempt = (patch) => claim({ ...options, claim: callback, ...patch });
  await assert.rejects(attempt({ claim: undefined }));
  state.genesisHash = hash();
  await assert.rejects(attempt(), /network/);
  assert.deepEqual(reads, ["getGenesisHash"]);
  state.genesisHash = genesisHash;
  const record = state.record;
  state.record = null;
  await assert.rejects(attempt(), { code: "QAVVI_NOT_FINALIZED" });
  state.record = record;
  await assert.rejects(attempt({ maxFeeLamports: "4999" }), /fee/);
  for (const change of [
    (r) => (r.transaction[0] += "="),
    (r) => (r.version = "legacy"),
    (r) => (r.slot = 0),
    (r) => (r.meta.err = { InstructionError: [0, "InvalidInstructionData"] }),
    (r) => r.meta.loadedAddresses.writable.push(options.sender),
    (r) => r.meta.innerInstructions.push({ index: 0, instructions: [{}] }),
    (r) => r.meta.postBalances[0]--,
    (r) => {
      r.meta.postBalances[1]--;
      r.meta.postBalances[2]++;
    },
  ]) {
    state.record = structuredClone(record);
    change(state.record);
    await assert.rejects(attempt());
  }
  assert.equal(callback.mock.callCount(), 0);
});

test("require matching mint, owner, program, decimals and exact raw movements on both sides", async (t) => {
  const { options, state } = await fixture(t);
  const initial = state.record;
  const callback = t.mock.fn(() => true);
  for (const change of [
    (m) => m.preTokenBalances.pop(),
    (m) => (m.postTokenBalances[1] = m.postTokenBalances[0]),
    (m) => (m.postTokenBalances[0].owner = options.sender),
    (m) => (m.preTokenBalances[0].owner = options.recipient),
    (m) => (m.postTokenBalances[0].mint = hash()),
    (m) =>
      (m.preTokenBalances[0].programId =
        "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
    (m) => (m.preTokenBalances[0].accountIndex = 0),
    (m) => (m.postTokenBalances[0].uiTokenAmount.decimals = 9),
    (m) => (m.preTokenBalances[0].uiTokenAmount.amount = "1000001"),
    (m) => (m.postTokenBalances[0].uiTokenAmount.amount = "999999"),
    (m) => (m.postTokenBalances[0].uiTokenAmount.amount = 1000000),
    (m) =>
      (m.postTokenBalances[1].uiTokenAmount.amount = "18446744073709551616"),
  ]) {
    state.record = structuredClone(initial);
    change(state.record.meta);
    await assert.rejects(claim({ ...options, claim: callback }));
  }
  assert.equal(callback.mock.callCount(), 0);
});

test("claim snapshots all original inputs and passes only immutable facts and the challenge", async (t) => {
  const { options, expected } = await fixture(t);
  const original = options.expectedChallenge;
  const callback = t.mock.fn(async (facts) => {
    assert(Object.isFrozen(facts));
    assert.deepEqual(facts, { ...expected, challenge: original });
    return true;
  });
  const args = { ...options, claim: callback };
  const pending = claim(args);
  args.expectedMessage.fill(0);
  args.expectedChallenge = challenge();
  args.expectedSignature = "";
  args.review.policy.maxAmount = "1";
  args.review.capsule = {};
  args.claim = () => assert.fail("callback changed");
  assert.deepEqual(await pending, expected);
  assert.equal(callback.mock.callCount(), 1);
});

test("only an explicit committed claim succeeds and an ambiguous outcome is never retried", async (t) => {
  const { options } = await fixture(t);
  for (const result of [
    false,
    1,
    "true",
    undefined,
    null,
    new Error("unknown commit"),
  ]) {
    const callback = t.mock.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    await assert.rejects(claim({ ...options, claim: callback }));
    assert.equal(callback.mock.callCount(), 1);
  }
});

test("atomic credit requires sign-off and rejects expiry, stale slots, duplicates and replay after restart", async (t) => {
  const { options, expected, state } = await fixture(t);
  const dir = mkdtempSync(join(tmpdir(), "qavvi-usdc-"));
  const dbPath = join(dir, "orders.db");
  const connections = [];
  function connect() {
    const db = new DatabaseSync(dbPath);
    connections.push(db);
    return db;
  }
  t.after(() => {
    for (const db of connections) db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const first = connect(),
    second = connect();
  first.exec(`CREATE TABLE orders (
    id INTEGER PRIMARY KEY, challenge TEXT UNIQUE NOT NULL, message BLOB UNIQUE NOT NULL,
    sender TEXT NOT NULL, recipient TEXT NOT NULL, amount TEXT NOT NULL, max_fee TEXT NOT NULL,
    first_slot INTEGER NOT NULL, last_slot INTEGER NOT NULL, settle_by INTEGER NOT NULL,
    consumed_at INTEGER, signature TEXT UNIQUE, settled_slot INTEGER
  ) STRICT`);
  first
    .prepare("INSERT INTO orders VALUES (1,?,?,?,?,?,?,?,?,?,NULL,NULL,NULL)")
    .run(
      options.expectedChallenge,
      options.expectedMessage,
      options.sender,
      options.recipient,
      options.amount,
      options.maxFeeLamports,
      expected.slot,
      expected.slot + 100,
      Date.now() + 60000,
    );
  const settle = (db) =>
    claim({
      ...options,
      claim: (payment) =>
        db
          .prepare(
            `UPDATE orders SET signature=?, settled_slot=?
      WHERE id=1 AND consumed_at IS NOT NULL AND signature IS NULL AND challenge=? AND message=?
      AND sender=? AND recipient=? AND amount=? AND max_fee=?
      AND ? BETWEEN first_slot AND last_slot AND settle_by>?`,
          )
          .run(
            payment.signature,
            payment.slot,
            payment.challenge,
            options.expectedMessage,
            payment.sender,
            payment.recipient,
            payment.amount,
            options.maxFeeLamports,
            payment.slot,
            Date.now(),
          ).changes === 1,
    });
  await assert.rejects(settle(first), /claim/);
  first
    .prepare("UPDATE orders SET consumed_at=?, settle_by=? WHERE id=1")
    .run(Date.now() - 10, Date.now() - 1);
  await assert.rejects(settle(first), /claim/);
  first
    .prepare("UPDATE orders SET settle_by=? WHERE id=1")
    .run(Date.now() + 60000);
  for (const slot of [expected.slot - 1, expected.slot + 101]) {
    state.record.slot = slot;
    await assert.rejects(settle(first), /claim/);
  }
  state.record.slot = expected.slot;
  const results = await Promise.allSettled([settle(first), settle(second)]);
  assert.deepEqual(
    results.filter((r) => r.status === "fulfilled").map((r) => r.value),
    [expected],
  );
  while (connections.length) connections.pop().close();
  const restarted = connect();
  await assert.rejects(settle(restarted), /claim/);
  assert.equal(
    restarted.prepare("SELECT signature FROM orders WHERE id=1").get()
      .signature,
    expected.signature,
  );
});
