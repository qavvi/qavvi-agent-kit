import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { createSolanaReview } from "qavvi-agent-kit/solana/review";
import { createMerchantReader } from "../examples/solana/merchant/reader.mjs";

// Only the trust root and the two RPC transports are synthetic.
// Both adapters share the SDK verifier, signed bytes and review evidence.
const affected = ["payment-settlement", "usdc-settlement"].map(
  (name) => new URL(`../src/capsules/${name}.js`, import.meta.url).href,
);
const mock =
  "data:text/javascript," +
  encodeURIComponent(
    "let v; export function set(x){v=x} export function paymentTrust(){return v}",
  );
const trust = await import(mock);
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (
      specifier === "./payment-trust.js" &&
      affected.includes(context.parentURL)
    )
      return { url: mock, shortCircuit: true };
    return next(specifier, context);
  },
});
export const { prepareOrder, terms } = await import(
  "../src/capsules/order-policy.js"
);
hook.deregister();

const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const slot = 400000000;
const block = () => bs58.encode(randomBytes(32));

export function paymentFixture(t) {
  const signer = randomBytes(32);
  t.after(() => {
    signer.fill(0);
    trust.set(undefined);
  });
  const sender = bs58.encode(ed25519.getPublicKey(signer));
  const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
  const base = { sender, recipient, maxFeeLamports: "5000" };
  const sol = { id: "sol-1", asset: "SOL", ...base, lamports: "1000000" };
  const usdc = { id: "usdc-1", asset: "USDC", ...base, amount: "1000000" };
  const rpc = {
    genesisHash,
    block: { context: { slot }, value: { blockhash: block() } },
    record: null,
    reads: [],
  };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "omit");
    const { jsonrpc, id, method, params, ...other } = JSON.parse(init.body);
    assert.deepEqual(other, {});
    rpc.reads.push(method);
    let result;
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      result = rpc.genesisHash;
    } else if (method === "getLatestBlockhash") {
      assert.deepEqual(params, [{ commitment: "confirmed" }]);
      result = rpc.block;
    } else {
      assert.equal(method, "getTransaction");
      assert.deepEqual(params, [
        rpc.signature,
        {
          encoding: "base64",
          commitment: "finalized",
          maxSupportedTransactionVersion: 0,
        },
      ]);
      await rpc.beforeRead?.();
      result = rpc.record;
    }
    return Response.json({ id, jsonrpc, result });
  });

  async function evidence(order) {
    const {
      id,
      payment: { message, challenge },
      asset,
    } = order;
    const policy =
      asset === "SOL"
        ? {
            sender,
            recipient,
            genesisHash,
            maxLamports: order.payment.lamports,
          }
        : {
            kind: "spl-transfer",
            sender,
            recipient,
            genesisHash,
            mint,
            decimals: 6,
            maxAmount: order.payment.amount,
          };
    const verifyHardware = ({ quote, reportData }) =>
      Buffer.from(quote).equals(reportData);
    const seed = randomBytes(32);
    const worker = await createSolanaWorker({
      seed,
      walletPolicy: true,
      attest: (d) => d,
    });
    seed.fill(0);
    const context = {
      message,
      challenge,
      policy,
      workerPin: worker.fingerprint,
      verifyHardware,
    };
    let review;
    try {
      const proof = await reviewSolanaTransaction({
        ...context,
        transport: worker,
        walletPolicy: true,
      });
      review = await createSolanaReview({ ...context, ...proof });
    } finally {
      worker.close();
    }
    trust.set({ workerPin: worker.fingerprint, verifyHardware });
    const sig = ed25519.sign(message, signer);
    const signature = bs58.encode(sig);
    const tokenBalance = (accountIndex, owner, amount) => ({
      accountIndex,
      owner,
      mint,
      programId: token,
      uiTokenAmount: { amount, decimals: 6 },
    });
    const balances =
      asset === "SOL"
        ? { preBalances: [3000000, 0, 1], postBalances: [1995000, 1000000, 1] }
        : {
            preBalances: [3000000, 2039280, 2039280, 1, 1],
            postBalances: [2995000, 2039280, 2039280, 1, 1],
            preTokenBalances: [
              tokenBalance(1, sender, order.payment.amount),
              tokenBalance(2, recipient, "0"),
            ],
            postTokenBalances: [
              tokenBalance(1, sender, "0"),
              tokenBalance(2, recipient, order.payment.amount),
            ],
          };
    rpc.signature = signature;
    rpc.record = {
      version: 0,
      slot: order.firstSlot,
      transaction: [
        Buffer.concat([Buffer.of(1), sig, message]).toString("base64"),
        "base64",
      ],
      meta: {
        err: null,
        fee: 5000,
        ...balances,
        innerInstructions: [],
        loadedAddresses: { readonly: [], writable: [] },
      },
    };
    return { id, review: structuredClone(review), signature };
  }
  return { sol, usdc, rpc, evidence };
}

const approval = ({ id, signBy, payment }, evidence) => ({
  id,
  expiresAt: evidence?.review.capsule.evidence.receipt.expiresAt ?? signBy,
  challenge: payment.challenge,
});

export { trust, approval, block, slot, genesisHash, mint };

export function invalidWitnesses() {
  const read = () => {
    throw Error("unexpected witness read");
  };
  const origin = "https://observer.invalid";
  return [
    undefined,
    null,
    false,
    {},
    { origin },
    { read },
    { origin, read: null },
    { origin, read, untrusted: true },
    ...[
      "http://observer.invalid",
      "https://user@observer.invalid",
      "https://observer.invalid/",
      "https://observer.invalid/private",
      "https://observer.invalid?key=private",
      "https://observer.invalid#private",
      "https://api.mainnet.solana.com",
      "https://api.mainnet-beta.solana.com",
      "https://api.mainnet.solana.com.",
    ].map((origin) => ({ origin, read })),
  ];
}

// Exercise the merchant reader over an entirely local transport. The witness
// gets only public lookup parameters. Never let a test touch a real RPC.
export function witnessFixture() {
  const witness = { genesisHash, reads: [] };
  const { origin, read } = createMerchantReader({
    endpoint: "https://observer.invalid/fixture",
    fetcher: async (url, init) => {
      assert.equal(url, "https://observer.invalid/fixture");
      const { id, method, params } = JSON.parse(init.body);
      witness.reads.push([method, params]);
      if (witness.offline) throw Error("offline");
      const result =
        method === "getGenesisHash" ? witness.genesisHash : witness.record;
      return Response.json({ jsonrpc: "2.0", id, result });
    },
  });
  witness.config = Object.freeze({
    origin,
    async read(method, params, ...options) {
      assert.ok(
        options.length === 0 ||
          (options.length === 1 &&
            Object.keys(options[0] ?? {}).every((k) => k === "signal")),
      );
      await witness.onRead?.(method);
      return read(method, params, ...options);
    },
  });
  return witness;
}

// Both adapters must reject an independent mismatch even when the witness
// describes an otherwise valid transfer within the merchant's fee/slot caps.
export async function exerciseWitness({
  store,
  input,
  rpc,
  witness,
  unchanged,
}) {
  const original = rpc.record;
  const before = await store.status(input.id);
  assert.equal(before.state, "pending");
  assert.deepEqual(witness.reads, []);
  const expectedReads = [
    ["getGenesisHash", []],
    [
      "getTransaction",
      [
        input.signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ],
    ],
  ];
  const expectedPrimary = expectedReads.map(([method]) => method);
  const onRead = witness.onRead;
  witness.onRead = (method) => {
    assert.deepEqual(rpc.reads, expectedPrimary);
    return onRead?.(method);
  };
  const unavailable = { code: "QAVVI_SETTLEMENT_UNAVAILABLE" };
  const disagreement = { code: "QAVVI_SETTLEMENT_DISAGREEMENT" };
  const read = async (action) => {
    rpc.reads.length = 0;
    witness.reads.length = 0;
    return store[action](input);
  };
  for (const action of ["verifyAndClaim", "reconcile"]) {
    witness.record = structuredClone(original);
    for (const key of ["settlementWitness", "read"]) {
      await assert.rejects(store[action]({ ...input, [key]: witness.config }));
    }
    // A matching witness can never stand in for missing primary evidence.
    rpc.record = null;
    await assert.rejects(read(action), { code: "QAVVI_NOT_FINALIZED" });
    assert.deepEqual(rpc.reads, expectedPrimary);
    assert.deepEqual(witness.reads, []);
    rpc.record = original;
    witness.offline = true;
    await assert.rejects(read(action), unavailable);
    assert.deepEqual(rpc.reads, expectedPrimary);
    assert.deepEqual(witness.reads, expectedReads.slice(0, 1));
    witness.offline = false;
    witness.genesisHash = block();
    await assert.rejects(read(action), disagreement);
    assert.deepEqual(witness.reads, expectedReads.slice(0, 1));
    witness.genesisHash = genesisHash;
    for (const change of [
      (r) => {
        r.slot++;
      },
      (r) => {
        r.meta.fee--;
        r.meta.postBalances[0]++;
      },
      (r) => {
        const bytes = Buffer.from(r.transaction[0], "base64");
        bytes[1] ^= 1;
        r.transaction[0] = bytes.toString("base64");
      },
      (r) => {
        if (r.meta.postTokenBalances)
          r.meta.postTokenBalances[1].uiTokenAmount.amount = "999999";
        else r.meta.postBalances[1]--;
      },
      (r) => {
        r.meta.err = "failed";
      },
      () => {
        witness.record = null;
      },
    ]) {
      witness.record = structuredClone(original);
      change(witness.record);
      await assert.rejects(
        read(action),
        witness.record === null ? unavailable : disagreement,
      );
      assert.deepEqual(rpc.reads, expectedPrimary);
      assert.deepEqual(witness.reads, expectedReads);
      assert.deepEqual(await store.status(input.id), before);
      unchanged();
    }
  }

  witness.record = structuredClone(original);
  const match = await read("reconcile");
  assert.equal(match.authorizesCredit, false);
  assert.deepEqual(match.order, before);
  assert.deepEqual(witness.reads, expectedReads);
  assert.deepEqual(rpc.reads, expectedPrimary);
  unchanged();
  const payment = await read("verifyAndClaim");
  assert.deepEqual(witness.reads, expectedReads);
  assert.deepEqual(rpc.reads, expectedPrimary);
  assert.equal(payment.signature, input.signature);
  assert.equal(payment.hardwareVerified, true);
  assert.equal(payment.slot, original.slot);
  assert.equal(payment.fee, original.meta.fee);
  assert.equal(
    payment.kind,
    before.asset === "SOL" ? "sol-transfer" : "spl-transfer",
  );
  assert.deepEqual(match.settlement, payment);
  const paid = await store.status(input.id);
  assert.equal(paid.state, "paid");
  assert.equal(paid.signature, input.signature);
  await assert.rejects(store.verifyAndClaim(input), /pending/);
  witness.record.slot++;
  await assert.rejects(read("reconcile"), disagreement);
  assert.deepEqual(await store.status(input.id), paid);
}
