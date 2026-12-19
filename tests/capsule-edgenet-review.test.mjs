import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, createHash } from "node:crypto";
import { createSolanaWorker } from "../src/capsules/solana.js";
import {
  buildEdgenetTransfer,
  edgenetGenesis,
} from "../src/capsules/edgenet.js";
import {
  edgenetReadRpc,
  genesis as devnet,
} from "../src/capsules/devnet-rpc.js";
import {
  reviewEdgenetTransfer,
  verifyEdgenetTransfer,
  reviewWithQavvi,
  verifyWithQavvi,
} from "../src/capsules/edgenet-review.js";

const sender = "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2";
const recipient = "3JF3sEqM796hk5WFqA6EtmEwJQ9quALszsfJyvXNQKy3";
const blockhash = "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4";
const build = (lamports = "900") =>
  buildEdgenetTransfer({ sender, recipient, blockhash, lamports });
const limits = () => ({
  sender,
  recipient,
  genesisHash: edgenetGenesis,
  maxLamports: "1000",
});

async function fixture(t) {
  // Local protocol double for the CPU quote only. Real DCAP verification
  // runs in examples/solana/edgenet-hardware.mjs with the production pins.
  const seed = randomBytes(32);
  const transport = await createSolanaWorker({
    seed,
    walletPolicy: true,
    attest: (data) => data,
  });
  seed.fill(0);
  t.after(() => transport.close());
  const nonce = randomBytes(32).toString("hex");
  let used = false;
  const store = {
    issue: () => nonce,
    consume(value, expiry) {
      assert.equal(value, nonce);
      assert.ok(expiry > Date.now());
      if (used) return false;
      used = true;
      return true;
    },
  };
  const calls = [];
  const connection = {
    getGenesisHash: () => edgenetGenesis,
    isBlockhashValid(hash, opts) {
      assert.equal(hash, blockhash);
      assert.equal(opts.commitment, "confirmed");
      calls.push(opts.minContextSlot);
      return { context: { slot: 42 }, value: true };
    },
  };
  const base = {
    message: build(),
    policy: limits(),
    workerPin: transport.fingerprint,
    verifyHardware: ({ quote, reportData }) =>
      Buffer.from(quote).equals(reportData),
  };
  return { base, options: { ...base, transport, store, connection }, calls };
}

test("Edgenet binds native bytes and wallet limits to the projected review across JSON export", async (t) => {
  const { base, options, calls } = await fixture(t);
  const { review, evidence } = JSON.parse(
    JSON.stringify(await reviewEdgenetTransfer(options)),
  );
  assert.deepEqual(calls, [1, 42]);
  assert.deepEqual(await verifyEdgenetTransfer({ ...base, review }), evidence);
  assert.equal(evidence.scope, "system-transfer-v0-projection");
  assert.equal(evidence.workerPin, base.workerPin);
  assert.equal(evidence.hardwareVerified, true);
  const receipt = review.capsule.evidence.receipt;
  const hashed = createHash("sha256")
    .update(JSON.stringify(receipt, Object.keys(receipt).sort()))
    .digest("hex");
  assert.equal(evidence.receiptSha256, hashed);
  for (const secret of [
    sender,
    recipient,
    blockhash,
    review.nonce,
    review.opening,
  ])
    assert.ok(!JSON.stringify(evidence).includes(secret));
  await assert.rejects(reviewEdgenetTransfer(options), /already used/);
  const verify = (change) =>
    verifyEdgenetTransfer({ ...base, review, ...change });
  await assert.rejects(verify({ message: build("901") }), /challenge mismatch/);
  const changed = build();
  changed[8] ^= 1;
  await assert.rejects(verify({ message: changed }), /challenge mismatch/);
  await assert.rejects(
    verify({ review: { ...review, nonce: randomBytes(32).toString("hex") } }),
    /challenge mismatch/,
  );
  await assert.rejects(
    verify({ policy: { ...limits(), maxLamports: "1001" } }),
    /policy/,
  );
  await assert.rejects(
    verify({ review: { ...review, opening: "ab".repeat(32) } }),
  );
  await assert.rejects(verify({ workerPin: "ff".repeat(32) }));
  await assert.rejects(verify({ verifyHardware: () => false }));
  await assert.rejects(verify({ verifyHardware: undefined }));
  await assert.rejects(
    verify({ review: { ...review, version: "another-network" } }),
  );
});

test("Edgenet rejects noncanonical framing and out-of-policy transfers before RPC", async () => {
  let contacted = false;
  const options = {
    policy: limits(),
    message: build(),
    connection: {
      getGenesisHash() {
        contacted = true;
        return devnet;
      },
    },
  };
  for (const index of [0, 1, 4, 40, 41, 42, 74, 106, 138, 145, 146, 150, 152]) {
    const message = build();
    message[index] ^= 1;
    await assert.rejects(reviewEdgenetTransfer({ ...options, message }));
  }
  for (const message of [
    build("1001"),
    build().slice(1),
    new Uint8Array([...build(), 0]),
  ])
    await assert.rejects(reviewEdgenetTransfer({ ...options, message }));
  await assert.rejects(
    reviewEdgenetTransfer({
      ...options,
      policy: { ...limits(), genesisHash: devnet },
    }),
    /Edgenet policy/,
  );
  assert.equal(contacted, false);
});

test("Edgenet rejects wrong network, expiry, stale context and inputs changed during a review", async (t) => {
  const { options } = await fixture(t);
  const withNetwork = (changes) =>
    reviewEdgenetTransfer({
      ...options,
      connection: { ...options.connection, ...changes },
    });
  await assert.rejects(
    withNetwork({ getGenesisHash: () => devnet }),
    /Wrong Solana cluster/,
  );
  let reads = 0;
  await assert.rejects(
    withNetwork({
      getGenesisHash: () => (reads++ === 0 ? edgenetGenesis : devnet),
    }),
    /Wrong Solana cluster/,
  );
  for (const late of [
    { value: false, context: { slot: 42 } },
    { value: true, context: { slot: 41 } },
    { value: true },
  ]) {
    await assert.rejects(
      withNetwork({
        isBlockhashValid: (hash, { minContextSlot }) =>
          minContextSlot === 1 ? { value: true, context: { slot: 42 } } : late,
      }),
      /Expired Edgenet/,
    );
  }
  const pending = reviewEdgenetTransfer(options);
  options.message[8] ^= 1;
  await assert.rejects(pending, /inputs changed/);
});

test("Edgenet rejects missing attestations and disallows replacing production pins or RPC", async (t) => {
  const { options } = await fixture(t);
  await assert.rejects(
    reviewEdgenetTransfer({ ...options, verifyHardware: undefined }),
  );
  await assert.rejects(
    reviewEdgenetTransfer({ ...options, verifyHardware: () => false }),
  );
  const { message, policy, store } = options;
  for (const key of [
    "workerPin",
    "connection",
    "verifyHardware",
    "transport",
  ]) {
    await assert.rejects(
      reviewWithQavvi({ message, policy, store, [key]: options[key] }),
      /Unexpected/,
    );
    await assert.rejects(
      verifyWithQavvi({ message, policy, review: {}, [key]: options[key] }),
      /Unexpected/,
    );
  }
});

test("Edgenet review and settlement reader allows three capped, fixed-origin RPC reads", async () => {
  const fetcher = async (url, opts) => {
    assert.equal(url, "https://edgenet.solana.com");
    assert.equal(opts.redirect, "error");
    assert.equal(opts.credentials, "omit");
    const { id, method } = JSON.parse(opts.body);
    return Response.json({ jsonrpc: "2.0", id, result: method });
  };
  for (const method of ["getGenesisHash", "isBlockhashValid", "getTransaction"])
    assert.equal(await edgenetReadRpc(fetcher, method, []), method);
  for (const method of [
    "sendTransaction",
    "simulateTransaction",
    "requestAirdrop",
    "getAccountInfo",
  ])
    assert.throws(() => edgenetReadRpc(fetcher, method, []), /Solana RPC/);
  await assert.rejects(
    edgenetReadRpc(
      async () => new Response("x".repeat(32 * 1024 + 1)),
      "getTransaction",
      [],
    ),
    /Solana RPC/,
  );
});
