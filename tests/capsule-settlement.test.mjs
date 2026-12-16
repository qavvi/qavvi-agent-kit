import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createTransferMessage,
  reviewSolanaTransaction,
} from "qavvi-agent-kit/solana";
import { createSolanaReview } from "qavvi-agent-kit/solana/review";
import { verifyDevnetSettlement } from "../src/capsules/settlement.js";

const devnet = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";

async function setup(format = "v0", hardware = false) {
  const signer = randomBytes(32);
  const policy = {
    genesisHash: devnet,
    sender: bs58.encode(ed25519.getPublicKey(signer)),
    recipient: bs58.encode(randomBytes(32)),
    maxLamports: "1000000",
  };
  const message = createTransferMessage({
    ...policy,
    format,
    lamports: policy.maxLamports,
    recentBlockhash: bs58.encode(randomBytes(32)),
  });
  const sig = ed25519.sign(message, signer);
  signer.fill(0);
  const signature = bs58.encode(sig);
  const wire = Buffer.concat([Buffer.of(1), sig, message]);
  // Hardware is a protocol double. The TDX suite exercises DCAP separately.
  const seed = randomBytes(32);
  const worker = await createSolanaWorker({
    seed,
    policy,
    attest: hardware ? (data) => data : undefined,
  });
  seed.fill(0);
  const verifyHardware = hardware
    ? ({ quote, reportData }) => Buffer.from(quote).equals(reportData)
    : undefined;
  const workerPin = worker.fingerprint;
  const input = {
    message,
    policy,
    workerPin,
    verifyHardware,
    challenge: randomBytes(32).toString("hex"),
  };
  try {
    const proof = await reviewSolanaTransaction({
      ...input,
      transport: worker,
    });
    const review = await createSolanaReview({ ...input, ...proof });
    const receipt = {
      slot: 1234567,
      version: format === "v0" ? 0 : "legacy",
      transaction: [wire.toString("base64"), "base64"],
      meta: {
        err: null,
        status: { Ok: null },
        fee: 5000,
        preBalances: [3000000, 0, 1],
        postBalances: [1995000, 1000000, 1],
      },
    };
    const calls = [];
    function rpc(record = receipt, genesis = devnet) {
      return async (url, init) => {
        assert.equal(url, "https://api.devnet.solana.com");
        assert.equal(init.redirect, "error");
        assert.equal(init.credentials, "omit");
        assert.equal(init.referrerPolicy, "no-referrer");
        assert.equal(init.method, "POST");
        const { jsonrpc, id, method, params, ...extra } = JSON.parse(init.body);
        assert.equal(jsonrpc, "2.0");
        assert.deepEqual(extra, {});
        calls.push({ method, params });
        return Response.json({
          jsonrpc,
          id,
          result: method === "getGenesisHash" ? genesis : record,
        });
      };
    }
    return {
      args: { review, workerPin, signature, verifyHardware, fetch: rpc() },
      calls,
      rpc,
      receipt,
    };
  } finally {
    worker.close();
  }
}

for (const format of ["legacy", "v0"]) {
  test(
    format +
      " verifies a devnet payment to a new recipient and only sends its public signature",
    async () => {
      const { args, calls } = await setup(format);
      args.review = structuredClone(args.review);
      const result = verifyDevnetSettlement(args);
      const { signature } = args;
      const { sender, recipient } = args.review.policy;
      args.review.policy.recipient = "changed";
      assert.deepEqual(await result, {
        kind: "sol-transfer",
        sender,
        recipient,
        lamports: "1000000",
        signature,
        slot: 1234567,
        fee: 5000,
        hardwareVerified: false,
      });
      assert.deepEqual(calls, [
        { method: "getGenesisHash", params: [] },
        {
          method: "getTransaction",
          params: [
            signature,
            {
              encoding: "base64",
              commitment: "finalized",
              maxSupportedTransactionVersion: 0,
            },
          ],
        },
      ]);
    },
  );
}

test("rejects a different worker, network or signature before disclosing the transaction ID", async () => {
  const { args, calls, rpc } = await setup();
  for (const change of [
    { workerPin: "0".repeat(64) },
    { signature: "1".repeat(64) },
    { signature: bs58.encode(randomBytes(64)) },
    { signature: "A".repeat(89) },
    {
      review: {
        ...args.review,
        policy: {
          ...args.review.policy,
          genesisHash: bs58.encode(randomBytes(32)),
        },
      },
    },
    { review: { ...args.review, opening: "0".repeat(64) } },
    { review: { ...args.review, message: "A".repeat(2000) } },
    { verifyHardware: () => true },
  ])
    await assert.rejects(verifyDevnetSettlement({ ...args, ...change }));
  assert.deepEqual(calls, []);
  await assert.rejects(
    verifyDevnetSettlement({ ...args, fetch: rpc(undefined, "other") }),
    /network/,
  );
  assert.deepEqual(calls, [{ method: "getGenesisHash", params: [] }]);
});

test("a hardware review requires its trusted verifier, with no downgrade on rejection", async () => {
  const { args, calls } = await setup("v0", true);
  for (const verifyHardware of [undefined, () => false]) {
    await assert.rejects(verifyDevnetSettlement({ ...args, verifyHardware }));
  }
  assert.deepEqual(calls, []);
  assert.equal((await verifyDevnetSettlement(args)).hardwareVerified, true);
});

test("a missing finalized record is distinct from errors or malformed responses", async () => {
  const { args, rpc } = await setup();
  await assert.rejects(verifyDevnetSettlement({ ...args, fetch: rpc(null) }), {
    code: "QAVVI_NOT_FINALIZED",
  });
  for (const fetch of [
    async () => new Response("too many", { status: 429 }),
    async () => new Response(" ".repeat(33000)),
    async () => new Response("<html>"),
    async () => Response.json({ jsonrpc: "2.0", id: 1, result: devnet }),
    async (_, init) =>
      Response.json({
        jsonrpc: "2.0",
        id: JSON.parse(init.body).id,
        error: { message: "untrusted response" },
        result: devnet,
      }),
  ])
    await assert.rejects(
      verifyDevnetSettlement({ ...args, fetch }),
      /RPC record/,
    );
});

test("rejects changed wire bytes, execution errors, wrong fee or unexplained account changes", async () => {
  const { args, receipt, rpc } = await setup();
  for (const edit of [
    (x) => (x.version = "legacy"),
    (x) => (x.slot = 0),
    (x) => (x.transaction[0] += "="),
    (x) => (x.transaction[0] = Buffer.alloc(217).toString("base64")),
    (x) => (x.transaction[1] = "base58"),
    (x) => (x.meta = null),
    (x) => (x.meta.err = "failed"),
    (x) => (x.meta.status = { Err: "failed" }),
    (x) => x.meta.fee--,
    (x) => x.meta.postBalances[0]--,
    (x) => x.meta.postBalances[1]++,
    (x) => x.meta.postBalances[2]++,
    (x) => x.meta.preBalances.push(0),
    (x) => (x.meta.preBalances[0] = Number.MAX_SAFE_INTEGER + 1),
    (x) => (x.meta.preBalances[0] = "3000000"),
  ]) {
    const changed = structuredClone(receipt);
    edit(changed);
    await assert.rejects(
      verifyDevnetSettlement({ ...args, fetch: rpc(changed) }),
    );
  }
});
