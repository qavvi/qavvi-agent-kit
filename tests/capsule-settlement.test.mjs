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
import {
  verifyDevnetSettlement,
  verifyMainnetSettlement,
} from "qavvi-agent-kit/solana/settlement";

const devnet = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";

async function setup(format = "v0", hardware = false, network = devnet) {
  const signer = randomBytes(32);
  const policy = {
    genesisHash: network,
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
    function rpc(record = receipt, genesis = network) {
      return async (url, init) => {
        assert.equal(
          url,
          network === mainnet
            ? "https://api.mainnet.solana.com"
            : "https://api.devnet.solana.com",
        );
        assert.equal(init.redirect, "error");
        assert.equal(init.credentials, "omit");
        assert.equal(init.referrerPolicy, "no-referrer");
        assert.equal(init.cache, "no-store");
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

// No public RPC or user keys. All records are synthetic with a random
// blockhash and a local quote double for the separate TDX verification layer.
function mainnetOptions({ args }) {
  return {
    review: args.review,
    verifyHardware: args.verifyHardware,
    workerPin: args.workerPin,
    expectedSignature: args.signature,
    expectedChallenge: args.review.challenge,
    maxFeeLamports: "5000",
  };
}

for (const format of ["legacy", "v0"]) {
  test(format + " SOL settlement checks optional counts and rejects unrelated effects", async () => {
    const { args, receipt, rpc } = await setup(format);
    const verify = (record) => verifyDevnetSettlement({ ...args, fetch: rpc(record) });
    const expected = await verify(receipt);
    for (const count of [null, 0, Number.MAX_SAFE_INTEGER]) {
      const record = structuredClone(receipt);
      record.transactionIndex = count;
      delete record.meta.status;
      Object.assign(record.meta, {
        computeUnitsConsumed: count,
        preTokenBalances: [], postTokenBalances: null, rewards: [],
        returnData: null, innerInstructions: null,
      });
      assert.deepEqual(await verify(record), expected);
    }
    for (const count of ["0", false, -1, 1.5, 2 ** 53]) {
      await assert.rejects(verify({ ...receipt, transactionIndex: count }));
      await assert.rejects(verify({
        ...receipt, meta: { ...receipt.meta, computeUnitsConsumed: count },
      }));
    }
    for (const patch of [
      { error: null }, { rewards: [{}] }, { returnData: {} },
      { preTokenBalances: [{}] }, { postTokenBalances: [{}] },
      { innerInstructions: [{}] }, { loadedAddresses: { writable: [] } },
    ]) {
      await assert.rejects(verify({ ...receipt, meta: { ...receipt.meta, ...patch } }));
    }
  });

  test(
    format +
      " mainnet verification is read-only and sends only the public ID and settings",
    async (t) => {
      const f = await setup(format, true, mainnet);
      t.mock.method(globalThis, "fetch", f.rpc());
      const options = mainnetOptions(f);
      options.review = structuredClone(options.review);
      const pending = verifyMainnetSettlement(options);
      options.review.policy.recipient = "changed";
      const result = await pending;
      assert.ok(Object.isFrozen(result));
      assert.deepEqual(result, {
        kind: "sol-transfer",
        network: "mainnet-beta",
        sender: f.args.review.policy.sender,
        recipient: f.args.review.policy.recipient,
        lamports: "1000000",
        signature: f.args.signature,
        slot: 1234567,
        fee: 5000,
        hardwareVerified: true,
      });
      assert.deepEqual(f.calls, [
        { method: "getGenesisHash", params: [] },
        {
          method: "getTransaction",
          params: [
            f.args.signature,
            {
              commitment: "finalized",
              encoding: "base64",
              maxSupportedTransactionVersion: 0,
            },
          ],
        },
      ]);
    },
  );

  test(
    format + " mainnet settlement rejects relabeling and nested results",
    async (t) => {
      const f = await setup(format, true, mainnet);
      const options = mainnetOptions(f);
      const { signature } = f.args;
      const labeled = { ...f.receipt, signature, transactionId: signature };
      const net = t.mock.method(globalThis, "fetch", f.rpc(labeled));
      assert.equal((await verifyMainnetSettlement(options)).signature, signature);

      const other = bs58.encode(randomBytes(64));
      const mismatch = /Transaction ID label mismatch/;
      for (const [patch, error] of [
        [{ transactionId: other }, mismatch],
        [{ signature: other }, mismatch],
        [{ transactionId: other, signature: other }, mismatch],
        [{ result: f.receipt }, /RPC envelope/],
      ]) {
        net.mock.mockImplementation(f.rpc({ ...labeled, ...patch }));
        await assert.rejects(verifyMainnetSettlement(options), error);
      }
    },
  );
}

test("wrong chain, endpoint overrides, software reviews and tampering fail before mainnet lookup", async (t) => {
  const net = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected RPC"),
  );
  const f = await setup("v0", true, mainnet);
  const d = await setup("v0", true);
  const options = mainnetOptions(f);
  const software = mainnetOptions(await setup("legacy", false, mainnet));
  for (const patch of [
    { expectedSignature: undefined },
    { expectedSignature: "1".repeat(64) },
    { expectedSignature: d.args.signature },
    { expectedChallenge: d.args.review.challenge },
    { verifyHardware: undefined },
    { verifyHardware: () => false },
    { workerPin: "0".repeat(64) },
    { review: { ...options.review, opening: "0".repeat(64) } },
    { maxFeeLamports: 5000 },
    { endpoint: "https://example.invalid" },
    { fetch: net },
    { ...software, verifyHardware: () => true },
    mainnetOptions(d),
    {
      ...mainnetOptions(d),
      review: {
        ...d.args.review,
        policy: { ...d.args.review.policy, genesisHash: mainnet },
      },
    },
  ])
    await assert.rejects(verifyMainnetSettlement({ ...options, ...patch }));
  await assert.rejects(verifyDevnetSettlement(f.args), /devnet review/);
  assert.equal(net.mock.callCount(), 0);
  assert.deepEqual(f.calls, []);
});

test("unexpected genesis, redirects and malformed RPC responses do not disclose the mainnet signature", async (t) => {
  const f = await setup("v0", true, mainnet);
  const net = t.mock.method(globalThis, "fetch", f.rpc(undefined, devnet));
  const options = mainnetOptions(f);
  await assert.rejects(
    verifyMainnetSettlement(options),
    /Wrong Solana network/,
  );
  assert.deepEqual(f.calls, [{ method: "getGenesisHash", params: [] }]);
  for (const response of [
    Response.redirect("https://example.invalid"),
    new Response("x".repeat(33000)),
    new Response("<html>"),
    Response.json({ jsonrpc: "2.0", id: "wrong", result: mainnet }),
  ]) {
    net.mock.mockImplementation(async () => response);
    await assert.rejects(verifyMainnetSettlement(options), /RPC record/);
  }
  assert.equal(net.mock.callCount(), 5);
});

test("mainnet requires exact signed bytes, successful execution and the approved fee", async (t) => {
  const f = await setup("legacy", true, mainnet);
  const options = mainnetOptions(f);
  const net = t.mock.method(globalThis, "fetch", f.rpc(null));
  await assert.rejects(verifyMainnetSettlement(options), {
    code: "QAVVI_NOT_FINALIZED",
  });
  net.mock.mockImplementation(f.rpc());
  await assert.rejects(
    verifyMainnetSettlement({ ...options, maxFeeLamports: "4999" }),
    /fee exceeds/,
  );
  for (const edit of [
    (x) => (x.transaction[0] = x.transaction[0].slice(4)),
    (x) => (x.version = 0),
    (x) => (x.meta.loadedAddresses = { writable: ["extra"], readonly: [] }),
    (x) => (x.meta.err = "failed"),
    (x) => (x.meta.status = { Err: "failed" }),
    (x) => x.meta.postBalances[1]++,
    (x) => (x.meta = null),
  ]) {
    const record = structuredClone(f.receipt);
    edit(record);
    net.mock.mockImplementation(f.rpc(record));
    await assert.rejects(verifyMainnetSettlement(options));
  }
});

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
