import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { sealArchive } from "../src/capsules/archive-codec.js";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import { createSolanaReview } from "../src/capsules/review.js";
import {
  createSolanaWorker,
  createTransferMessage,
  createTokenTransferMessage,
  reviewSolanaTransaction,
} from "../src/capsules/solana.js";
import { TOKEN_PROGRAM_ID } from "../src/capsules/token.js";
import { usdcMint } from "../src/capsules/usdc-terms.js";

// A simulated hardware trust source, actual encrypted reviews, Ed25519
// signatures, archive codec and merchant verification. No remote requests.
const modules = ["usdc-recovery", "usdc-settlement", "payment-recovery"].map(
  (name) => new URL("../src/capsules/" + name + ".js", import.meta.url).href,
);
const mockUrl =
  "data:text/javascript," +
  encodeURIComponent(`
  export const settings = {};
  export function paymentTrust() { return settings.trust; }
`);
const { settings } = await import(mockUrl);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === "./payment-trust.js" && modules.includes(context.parentURL))
      return { shortCircuit: true, url: mockUrl };
    return next(id, context);
  },
});
const {
  createUsdcPaymentRecovery: create,
  unlockUsdcPaymentRecovery: unlock,
  verifyUsdcPaymentRecovery: verify,
  usdcPaymentRecoveryVersion: version,
} = await import(modules[0]);
const { createPaymentRecovery, unlockPaymentRecovery, paymentRecoveryVersion } =
  await import(modules[2]);
hooks.deregister();

const hex = () => randomBytes(32).toString("hex");
const key = () => bs58.encode(ed25519.getPublicKey(randomBytes(32)));
const forbidden = () => assert.fail("Unexpected network request");
beforeEach(async (t) => {
  t.mock.method(globalThis, "fetch", forbidden);
  settings.worker = await createSolanaWorker({
    walletPolicy: true,
    seed: randomBytes(32),
    attest: (bytes) => bytes,
  });
  t.after(() => settings.worker.close());
  settings.trust = {
    workerPin: settings.worker.fingerprint,
    verifyHardware: ({ quote, reportData }) =>
      Buffer.from(quote).equals(reportData),
  };
});

async function fixture({
  sol = false,
  mint = usdcMint,
  decimals = 6,
  amount = "12500000",
  maxAmount = amount,
  genesisHash = mainnetGenesis,
} = {}) {
  const seed = randomBytes(32);
  const sender = bs58.encode(ed25519.getPublicKey(seed));
  const recipient = key();
  const challenge = hex();
  const common = { sender, recipient, format: "v0", recentBlockhash: key() };
  const message = sol
    ? createTransferMessage({ ...common, lamports: amount })
    : createTokenTransferMessage({ ...common, amount, mint, decimals });
  const sig = ed25519.sign(message, seed);
  seed.fill(0);
  const signature = bs58.encode(sig);
  const signedTransaction = Uint8Array.of(1, ...sig, ...message);
  const policy = sol
    ? { sender, recipient, genesisHash, maxLamports: maxAmount }
    : {
        sender,
        recipient,
        genesisHash,
        maxAmount,
        kind: "spl-transfer",
        mint,
        decimals,
      };
  const context = { message, policy, challenge, ...settings.trust };
  const proof = await reviewSolanaTransaction({
    ...context,
    transport: settings.worker,
    walletPolicy: true,
  });
  const review = await createSolanaReview({ ...context, ...proof });
  const passphrase = hex();
  return {
    create: { review, signedTransaction, passphrase },
    signature,
    passphrase,
    intent: {
      sender,
      recipient,
      amount,
      expectedMessage: message,
      expectedChallenge: challenge,
      maxFeeLamports: "5000",
    },
  };
}

function mockSettlement(s) {
  const { sender, recipient, amount } = s.intent;
  const token = (accountIndex, owner, value) => ({
    accountIndex,
    owner,
    programId: TOKEN_PROGRAM_ID,
    mint: usdcMint,
    uiTokenAmount: { amount: value, decimals: 6 },
  });
  const state = {
    genesis: mainnetGenesis,
    record: {
      slot: 500,
      version: 0,
      transaction: [
        Buffer.from(s.create.signedTransaction).toString("base64"),
        "base64",
      ],
      meta: {
        fee: 5000,
        err: null,
        preBalances: [90000, 2039280, 2039280, 1, 1461600],
        postBalances: [85000, 2039280, 2039280, 1, 1461600],
        preTokenBalances: [token(1, sender, amount), token(2, recipient, "0")],
        postTokenBalances: [token(1, sender, "0"), token(2, recipient, amount)],
      },
    },
  };
  fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    const { jsonrpc, id, method, params, ...other } = JSON.parse(init.body);
    assert.deepEqual(other, {});
    if (method === "getGenesisHash") assert.deepEqual(params, []);
    else {
      assert.equal(method, "getTransaction");
      assert.deepEqual(params, [
        s.signature,
        {
          commitment: "finalized",
          encoding: "base64",
          maxSupportedTransactionVersion: 0,
        },
      ]);
    }
    return Response.json({
      jsonrpc,
      id,
      result: method === "getGenesisHash" ? state.genesis : state.record,
    });
  });
  return state;
}

test("USDC recovery snapshots inputs and unlocks locally without revealing transaction details in the header", async () => {
  const s = await fixture();
  const { review } = s.create;
  const editable = structuredClone(review);
  const saving = create({ ...s.create, review: editable });
  editable.message = "";
  s.create.signedTransaction.fill(0);
  const archive = await saving;
  assert.ok(Object.isFrozen(archive));
  assert.equal(version, "qavvi-encrypted-mainnet-usdc-payment-v1");
  assert.equal(archive.version, version);
  assert.deepEqual(Object.keys(archive).sort(), [
    "ciphertext",
    "iv",
    "salt",
    "version",
  ]);
  const json = JSON.stringify(archive);
  for (const secret of [
    s.signature,
    s.passphrase,
    review.message,
    review.opening,
    s.intent.sender,
    s.intent.recipient,
    s.intent.expectedChallenge,
  ]) {
    assert.ok(!json.includes(secret));
  }
  const saved = JSON.parse(json);
  const opening = unlock({ archive: saved, passphrase: s.passphrase });
  saved.ciphertext = "";
  const result = await opening;
  assert.ok(Object.isFrozen(result));
  assert.ok(Object.isFrozen(result.review.policy));
  assert.ok(Object.isFrozen(result.review.capsule.evidence.receipt));
  assert.deepEqual(result, { review, signature: s.signature });
  assert.equal(fetch.mock.callCount(), 0);
});

test("SOL and USDC recoveries remain separate even if the version is relabeled", async () => {
  const a = await fixture();
  const b = await fixture({ sol: true });
  const usdc = await create(a.create);
  const sol = await createPaymentRecovery(b.create);
  const opened = await unlockPaymentRecovery({
    archive: sol,
    passphrase: b.passphrase,
  });
  assert.deepEqual(opened, { review: b.create.review, signature: b.signature });
  await assert.rejects(create(b.create));
  await assert.rejects(createPaymentRecovery(a.create));
  for (const archive of [sol, { ...sol, version }]) {
    await assert.rejects(unlock({ archive, passphrase: b.passphrase }));
    await assert.rejects(
      verify({ archive, passphrase: b.passphrase, ...a.intent }),
    );
  }
  for (const archive of [usdc, { ...usdc, version: paymentRecoveryVersion }]) {
    await assert.rejects(
      unlockPaymentRecovery({ archive, passphrase: a.passphrase }),
    );
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("even properly signed token reviews must match mainnet, exact USDC mint, precision and amount", async () => {
  for (const patch of [
    { mint: key() },
    { decimals: 5 },
    { maxAmount: "12500001" },
    { genesisHash: key() },
  ]) {
    const s = await fixture(patch);
    await assert.rejects(create(s.create), /signed mainnet USDC/);
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("refuses invalid signatures, altered bytes, changed challenges and hardware failures before saving", async () => {
  const { create: input } = await fixture();
  for (const offset of [0, 1, 65, 65 + 165, 65 + 206, 280]) {
    const changed = input.signedTransaction.slice();
    changed[offset] ^= 1;
    await assert.rejects(create({ ...input, signedTransaction: changed }));
  }
  for (const patch of [
    { passphrase: "too short" },
    { signedTransaction: input.signedTransaction.slice(1) },
    { signedTransaction: new Uint8Array(new SharedArrayBuffer(281)) },
    { review: { ...input.review, challenge: hex() } },
    { review: { ...input.review, opening: hex() } },
    { workerPin: settings.trust.workerPin },
    { verifyHardware: () => true },
  ])
    await assert.rejects(create({ ...input, ...patch }));
  settings.trust.verifyHardware = () => false;
  await assert.rejects(create(input), /signed mainnet USDC/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a password alone cannot authenticate untrusted contents or change the worker pin", async () => {
  const s = await fixture();
  const { review, passphrase } = s.create;
  const { signature } = s;
  for (const content of [
    { review, signature: bs58.encode(randomBytes(64)) },
    { review, signature, workerPin: settings.trust.workerPin },
    { review: { ...review, opening: hex() }, signature },
  ]) {
    // A file encrypted by an outside producer still needs matching evidence.
    const archive = await sealArchive(
      version,
      content,
      passphrase,
      async () => {},
    );
    await assert.rejects(unlock({ archive, passphrase }), /Cannot open/);
    await assert.rejects(verify({ archive, passphrase, ...s.intent }));
  }
  const archive = await create(s.create);
  settings.trust.workerPin = hex();
  await assert.rejects(unlock({ archive, passphrase }), /Cannot open/);
  await assert.rejects(verify({ archive, passphrase, ...s.intent }));
  assert.equal(fetch.mock.callCount(), 0);
});

test("rejects a changed file, wrong passphrase or extra options before Solana RPC", async () => {
  const s = await fixture();
  const archive = await create(s.create);
  const input = { archive, passphrase: s.passphrase };
  const change = (text) => (text[0] === "A" ? "B" : "A") + text.slice(1);
  for (const patch of [
    { passphrase: hex() },
    { archive: { ...archive, salt: change(archive.salt) } },
    { archive: { ...archive, iv: change(archive.iv) } },
    { archive: { ...archive, ciphertext: change(archive.ciphertext) } },
    { archive: { ...archive, signature: s.signature } },
    { workerPin: settings.trust.workerPin },
    { verifyHardware: () => true },
    { fetch: forbidden },
    { claim: forbidden },
    { expectedSignature: s.signature },
  ]) {
    await assert.rejects(unlock({ ...input, ...patch }));
    await assert.rejects(verify({ ...input, ...s.intent, ...patch }));
  }
  assert.equal(fetch.mock.callCount(), 0);
});

test("verification uses independent immutable order terms and returns a minimal receipt", async () => {
  const s = await fixture({ amount: "9007199254740993" });
  const archive = await create(s.create);
  const input = { archive, passphrase: s.passphrase, ...s.intent };
  const other = input.expectedMessage.slice();
  other[165] ^= 1;
  for (const field of Object.keys(s.intent)) {
    const copy = { ...input };
    delete copy[field];
    await assert.rejects(verify(copy));
  }
  for (const patch of [
    { amount: "9007199254740992" },
    { sender: key() },
    { recipient: key() },
    { expectedMessage: other },
    { expectedChallenge: hex() },
    { maxFeeLamports: 5000 },
    { mint: usdcMint },
    { decimals: 6 },
  ])
    await assert.rejects(verify({ ...input, ...patch }));
  assert.equal(fetch.mock.callCount(), 0);
  mockSettlement(s);
  const pending = verify(input);
  input.expectedMessage.fill(0);
  input.amount = "1";
  const result = await pending;
  assert.ok(Object.isFrozen(result));
  assert.deepEqual(result, {
    verified: true,
    scope: "mainnet-usdc-payment",
    kind: "spl-transfer",
    slot: 500,
    feeLamports: 5000,
    hardwareVerified: true,
    authorizesSigning: false,
  });
  assert.equal(fetch.mock.callCount(), 2);
});

test("unknown finality, excessive fees, changed balances and wrong genesis never count as success", async () => {
  const s = await fixture();
  const archive = await create(s.create);
  const input = { archive, passphrase: s.passphrase, ...s.intent };
  const state = mockSettlement(s);
  await assert.rejects(verify({ ...input, maxFeeLamports: "4999" }), /fee/);
  state.record.meta.postTokenBalances[1].uiTokenAmount.amount = "1";
  await assert.rejects(verify(input), /Token balances/);
  state.record = null;
  await assert.rejects(verify(input), { code: "QAVVI_NOT_FINALIZED" });
  state.genesis = key();
  await assert.rejects(verify(input), /network/);
  assert.equal(fetch.mock.callCount(), 7);
});
