import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createTransferMessage,
  createTokenTransferMessage,
  createSwapMessage,
  inspectSolanaTransaction,
  reviewSolanaTransaction,
  signReviewedTransfer,
  verifySolanaCapsule,
} from "qavvi-agent-kit/solana";
import {
  createHostedWorker,
  reviewHostedTransaction,
} from "qavvi-agent-kit/solana/hosted";
import {
  createSolanaReview,
  verifySolanaReview,
} from "qavvi-agent-kit/solana/review";
import {
  encryptSolanaReview,
  decryptSolanaReview,
} from "qavvi-agent-kit/solana/archive";
import { sealRequest } from "../shared/sealed.js";

const hex = () => randomBytes(32).toString("hex");
const secret = randomBytes(32);
const sender = bs58.encode(ed25519.getPublicKey(secret));
const recipient = bs58.encode(randomBytes(32));
const recentBlockhash = bs58.encode(randomBytes(32));
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const sol = { sender, recipient, genesisHash, maxLamports: "20000" };
const token = {
  kind: "spl-transfer",
  sender,
  recipient,
  genesisHash,
  mint,
  decimals: 6,
  maxAmount: "2000000",
};
const swap = {
  kind: "raydium-swap",
  sender,
  genesisHash,
  pool: "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4",
  ammConfig: "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: mint,
  inputDecimals: 9,
  outputDecimals: 6,
  maxAmountIn: "10000000",
  minAmountOut: "15000000",
};
const native = (lamports = "15000") =>
  createTransferMessage({ ...sol, lamports, recentBlockhash });
const spl = (amount = "1000000") =>
  createTokenTransferMessage({ ...token, amount, recentBlockhash });
const trade = (minimumAmountOut = "25000000") =>
  createSwapMessage({
    ...swap,
    amountIn: "1000000",
    minimumAmountOut,
    recentBlockhash,
    format: "v0",
  });

// Simulate atomic delete-and-return on two independent runtime instances.
// A production implementation also encrypts at rest.
async function setup(t) {
  const seed = randomBytes(32);
  const keys = new Map();
  const buffers = [];
  const store = {
    async put(id, key, expiresAt) {
      assert.match(id, /^[0-9a-f]{64}$/);
      assert.equal(key.length, 32);
      assert.ok(!keys.has(id));
      assert.ok(expiresAt > Date.now());
      buffers.push(key);
      keys.set(id, { key: Uint8Array.from(key), expiresAt });
    },
    async take(id) {
      const record = keys.get(id);
      if (!record || record.expiresAt <= Date.now()) return null;
      keys.delete(id);
      buffers.push(record.key);
      return record.key;
    },
  };
  const issuer = await createHostedWorker({ seed, store });
  const reviewer = await createHostedWorker({ seed, store });
  t.after(() => {
    issuer.close();
    reviewer.close();
  });
  const workerPin = issuer.fingerprint;
  assert.equal(workerPin, reviewer.fingerprint);
  const calls = [];
  const fetch = async (url, options) => {
    assert.equal(options.method, "POST");
    assert.equal(options.credentials, "omit");
    assert.equal(options.redirect, "error");
    assert.equal(options.cache, "no-store");
    assert.ok(Buffer.byteLength(options.body) <= 24 * 1024);
    calls.push({ url, body: options.body });
    if (url.endsWith("/manifest")) {
      assert.equal(options.body, "{}");
      return Response.json(await issuer.manifest());
    }
    assert.ok(url.endsWith("/review"));
    return Response.json(await reviewer.review(JSON.parse(options.body)));
  };
  const input = {
    message: native(),
    policy: sol,
    workerPin,
    challenge: hex(),
    fetch,
  };
  return { issuer, reviewer, keys, buffers, calls, input, seed, store };
}

for (const [kind, policy, create, alternate] of [
  ["SOL", sol, native, "14999"],
  ["SPL", token, spl, "1000001"],
  ["Raydium", swap, trade, "20000000"],
]) {
  test(
    "hosted " +
      kind +
      " review binds the encrypted wallet policy and every byte",
    async (t) => {
      const { input, buffers, calls, keys } = await setup(t);
      const options = { ...input, policy, message: create() };
      const result = await reviewHostedTransaction(options);
      assert.equal(
        result.capsule.evidence.manifest.model,
        "qavvi/solana-hosted-v1",
      );
      assert.deepEqual(
        calls.map(({ url }) => url),
        [
          "https://qavvi.xyz/api/solana/v1/manifest",
          "https://qavvi.xyz/api/solana/v1/review",
        ],
      );
      assert.equal(keys.size, 0);
      assert.equal(buffers.length, 2);
      assert.ok(buffers.every((bytes) => bytes.every((b) => b === 0)));
      const transcript = JSON.stringify({ calls, capsule: result.capsule });
      for (const value of [
        genesisHash,
        sender,
        recipient,
        recentBlockhash,
        mint,
        input.challenge,
        result.opening,
        Buffer.from(options.message).toString("base64"),
      ])
        assert.ok(!transcript.includes(value));
      const full = { ...options, ...result };
      const checked = await inspectSolanaTransaction(full);
      assert.equal(checked.hardwareVerified, false);
      assert.deepEqual(checked.policy, policy);
      const review = await createSolanaReview(full);
      for (const [candidate, matches] of [
        [create(), true],
        [create(alternate), false],
      ]) {
        const comparison = await verifySolanaReview({
          workerPin: options.workerPin,
          review,
          candidate,
        });
        assert.equal(comparison.matches, matches);
        assert.equal(comparison.authorizesSigning, false);
      }
      for (const patch of [
        { message: create(alternate) },
        { challenge: hex() },
        { opening: hex() },
        { workerPin: hex() },
        { verifyHardware: () => true },
      ])
        await assert.rejects(inspectSolanaTransaction({ ...full, ...patch }));
      await assert.rejects(
        verifySolanaCapsule({ ...full, verifyHardware: () => true }),
      );
      const altered = structuredClone(result.capsule);
      altered.evidence.manifest.model = "qavvi/solana-transaction-v2";
      await assert.rejects(verifySolanaCapsule({ ...full, capsule: altered }));
    },
  );
}

test("the wallet checks its own limits and blocks altered messages before consent", async (t) => {
  const { input } = await setup(t);
  const result = await reviewHostedTransaction(input);
  const calls = [];
  const wallet = {
    ...input,
    ...result,
    connection: {
      getGenesisHash: () => genesisHash,
      isBlockhashValid: () => ({ value: true }),
    },
    confirm() {
      calls.push("confirm");
      return true;
    },
    consume() {
      calls.push("consume");
      return true;
    },
    signTransaction(unsigned) {
      calls.push("sign");
      unsigned.set(ed25519.sign(unsigned.subarray(65), secret), 1);
      return unsigned;
    },
  };
  await assert.rejects(
    signReviewedTransfer({ ...wallet, message: native("16000") }),
  );
  await assert.rejects(
    signReviewedTransfer({
      ...wallet,
      policy: { ...sol, maxLamports: "30000" },
    }),
  );
  await assert.rejects(
    signReviewedTransfer({ ...wallet, verifyHardware: () => true }),
  );
  assert.deepEqual(calls, []);
  const bytes = await signReviewedTransfer(wallet);
  assert.deepEqual(bytes.subarray(65), input.message);
  assert.deepEqual(calls, ["confirm", "consume", "sign"]);
});

test("replicas consume one manifest once, including when two fresh envelopes compete", async (t) => {
  const { issuer, reviewer, input, keys } = await setup(t);
  const manifest = await issuer.manifest();
  const envelope = async () => {
    const { request } = await sealRequest(manifest, input.workerPin, {
      policy: sol,
      challenge: hex(),
      opening: hex(),
      message: Buffer.from(input.message).toString("base64"),
    });
    return { manifest, request };
  };
  const a = await envelope();
  const b = await envelope();
  assert.notEqual(a.request.id, b.request.id);
  assert.ok(keys.has(a.request.manifestHash));
  const results = await Promise.allSettled([
    issuer.review(a),
    reviewer.review(a),
    reviewer.review(b),
  ]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(keys.size, 0);
  await assert.rejects(reviewer.review(b));
});

test("invalid encrypted requests cannot produce receipts and never recover a consumed key", async (t) => {
  const { issuer, reviewer, input, keys } = await setup(t);
  for (const patch of [
    { policy: { ...sol, maxLamports: "1" } },
    { policy: { ...sol, extra: 1 } },
    { policy: undefined },
    { extra: 1 },
    { opening: "bad" },
    null,
  ]) {
    const manifest = await issuer.manifest();
    const { request } = await sealRequest(manifest, input.workerPin, {
      policy: sol,
      challenge: hex(),
      opening: hex(),
      message: Buffer.from(input.message).toString("base64"),
      ...patch,
    });
    const changed = structuredClone(request);
    if (!patch)
      changed.ciphertext =
        (changed.ciphertext[0] === "A" ? "B" : "A") +
        changed.ciphertext.slice(1);
    await assert.rejects(reviewer.review({ manifest, request: changed }));
    assert.equal(keys.size, 0);
    await assert.rejects(reviewer.review({ manifest, request }));
  }
});

test("a wrong pin, weak URL or profile downgrade sends no review", async (t) => {
  const { issuer, input, seed, store, calls } = await setup(t);
  const local = await createSolanaWorker({ seed, policy: sol });
  t.after(() => local.close());
  assert.notEqual(local.fingerprint, input.workerPin);
  await assert.rejects(createHostedWorker({ seed, store, policy: sol }));
  await assert.rejects(createHostedWorker({ seed, store: {} }));
  await assert.rejects(
    reviewHostedTransaction({ ...input, url: "http://example.org" }),
  );
  await assert.rejects(
    reviewHostedTransaction({ ...input, verifyHardware: () => true }),
  );
  await assert.rejects(
    reviewHostedTransaction({ ...input, message: native("30000") }),
  );
  assert.equal(calls.length, 0);
  await assert.rejects(reviewHostedTransaction({ ...input, workerPin: hex() }));
  assert.equal(calls.length, 1);
  await assert.rejects(
    reviewHostedTransaction({
      ...input,
      workerPin: local.fingerprint,
      fetch: async () => Response.json(await local.manifest()),
    }),
    /Unexpected Capsule worker/,
  );
  await assert.rejects(
    reviewSolanaTransaction({ ...input, transport: issuer }),
    /Unexpected Capsule worker/,
  );
});

test("hosted archives decrypt and the offline CLI checks the signed receipt", async (t) => {
  const { input } = await setup(t);
  const result = await reviewHostedTransaction(input);
  const review = await createSolanaReview({ ...input, ...result });
  const auth = { workerPin: input.workerPin, passphrase: hex() };
  const archive = await encryptSolanaReview({ ...auth, review });
  const opened = await decryptSolanaReview({ ...auth, archive });
  assert.deepEqual(opened, review);
  const dir = await mkdtemp(join(tmpdir(), "qavvi-hosted-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "evidence.json");
  await writeFile(path, JSON.stringify(opened.capsule), { mode: 0o600 });
  const cli = fileURLToPath(
    new URL("../cli/verify-solana-capsule.mjs", import.meta.url),
  );
  const checked = JSON.parse(
    execFileSync(process.execPath, [cli, path, "--pin", input.workerPin]),
  );
  assert.equal(checked.verified, true);
  assert.equal(checked.hardwareVerified, false);
  assert.equal(checked.scope, "signed-evidence-only");
});

test("expired manifests and storage failures stop the exchange without retries", async (t) => {
  const { issuer, reviewer, input, seed, store } = await setup(t);
  const manifest = await issuer.manifest();
  const { request } = await sealRequest(manifest, input.workerPin, {
    policy: sol,
    challenge: hex(),
    opening: hex(),
    message: Buffer.from(input.message).toString("base64"),
  });
  let retained;
  const failed = await createHostedWorker({
    seed,
    store: {
      async put(id, key) {
        retained = key;
        throw Error("store unavailable");
      },
      async take() {
        throw Error("store unavailable");
      },
    },
  });
  t.after(() => failed.close());
  await assert.rejects(failed.manifest(), /store unavailable/);
  assert.ok(retained.every((b) => b === 0));
  await assert.rejects(
    failed.review({ manifest, request }),
    /store unavailable/,
  );
  const take = t.mock.method(store, "take");
  t.mock.method(Date, "now", () => request.expiresAt);
  await assert.rejects(reviewer.review({ manifest, request }), /expired/);
  assert.equal(take.mock.callCount(), 0);
});
