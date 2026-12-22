import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { createSolanaWorker } from "../src/capsules/solana.js";
import {
  associatedTokenAddress,
  createTokenTransferMessage,
  TOKEN_PROGRAM_ID,
} from "../src/capsules/token.js";
import { reviewMainnetUsdcPayment as pinnedReview } from "../src/capsules/usdc-guard.js";

// Isolate the hardware trust source in this process. The production exports
// have no override. Exercise the SDK's encryption, signatures and wire checks.
const guardUrl = new URL("../src/capsules/usdc-guard.js?mock", import.meta.url);
const settlementUrl = new URL(
  "../src/capsules/usdc-settlement.js?mock",
  import.meta.url,
);
const mockUrl =
  "data:text/javascript," +
  encodeURIComponent(`
  export const fixture = {};
  export function paymentTrust() { return fixture.trust(); }
  export function paymentTransport() { return fixture.transport(); }
`);
const { fixture } = await import(mockUrl);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (
      id === "./payment-trust.js" &&
      [guardUrl.href, settlementUrl.href].includes(context.parentURL)
    )
      return { shortCircuit: true, url: mockUrl };
    return next(id, context);
  },
});
const { reviewMainnetUsdcPayment: review } = await import(guardUrl);
const { claimMainnetUsdcPayment: claim } = await import(settlementUrl);
hooks.deregister();

const mainnet = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const owner = () => bs58.encode(ed25519.getPublicKey(randomBytes(32)));
const nonce = () => randomBytes(32).toString("hex");
const forbidden = () =>
  assert.fail("No network, connect or submission allowed");
beforeEach((t) => {
  t.mock.method(globalThis, "fetch", forbidden);
  fixture.trust = t.mock.fn(forbidden);
  fixture.transport = t.mock.fn(forbidden);
});

function order(sender = owner(), changes = {}) {
  const recipient = owner();
  const amount = "1000000";
  const message = createTokenTransferMessage({
    sender,
    recipient,
    amount,
    mint,
    decimals: 6,
    format: "v0",
    recentBlockhash: bs58.encode(randomBytes(32)),
    ...changes,
  });
  return { message, sender, recipient, amount, challenge: nonce() };
}

function tokenAccount(authority, balance) {
  const data = Buffer.alloc(165);
  data.set(bs58.decode(mint));
  data.set(bs58.decode(authority), 32);
  data.writeBigUInt64LE(balance, 64);
  data[108] = 1;
  return data;
}

async function setup(t) {
  const seed = randomBytes(32);
  const publicKey = ed25519.getPublicKey(seed);
  const input = order(bs58.encode(publicKey));
  const expected = structuredClone(input);
  const { sender, recipient, amount, challenge, message } = expected;
  const mintState = Buffer.alloc(82);
  mintState[44] = 6;
  mintState[45] = 1;
  const state = {
    input,
    expected,
    events: [],
    slot: 210,
    fee: 5000,
    valid: true,
    used: false,
    accounts: [
      mintState,
      tokenAccount(sender, BigInt(amount)),
      tokenAccount(recipient, 0n),
    ].map((data) => ({ data, owner: TOKEN_PROGRAM_ID, executable: false })),
    edit: () => {},
  };
  const key = randomBytes(32);
  const attest = (bytes) => createHmac("sha256", key).update(bytes).digest();
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    walletPolicy: true,
    attest,
  });
  t.after(() => {
    worker.close();
    key.fill(0);
    seed.fill(0);
  });
  fixture.trust = () => ({
    workerPin: worker.fingerprint,
    verifyHardware: ({ reportData, quote }) =>
      state.valid && attest(reportData).equals(quote),
  });
  fixture.transport = () => worker;

  const chains = ["solana:mainnet"];
  const sign = "solana:signTransaction";
  const account = { publicKey, address: sender, chains, features: [sign] };
  const wallet = {
    version: "1.0.0",
    chains,
    accounts: [account],
    features: {
      "standard:connect": { connect: forbidden },
      "solana:signAndSendTransaction": { signAndSendTransaction: forbidden },
      [sign]: {
        version: "1.0.0",
        supportedTransactionVersions: [0],
        signTransaction({ transaction, account: selected, chain }) {
          state.events.push("sign");
          assert.equal(chain, "solana:mainnet");
          assert.equal(selected, account);
          assert.deepEqual(transaction.subarray(65), message);
          const signedTransaction = transaction.slice();
          signedTransaction.set(ed25519.sign(message, seed), 1);
          state.edit(signedTransaction);
          return [{ signedTransaction }];
        },
      },
    },
  };
  const bank = (value) => ({ context: { slot: ++state.slot }, value });
  state.options = {
    wallet,
    account,
    connection: {
      getGenesisHash() {
        state.events.push("cluster");
        return mainnet;
      },
      getMultipleAccountsInfoAndContext(keys, commitment) {
        state.events.push("accounts");
        assert.equal(commitment, "confirmed");
        assert.deepEqual(
          keys.map((key) => key.toBase58()),
          [
            mint,
            associatedTokenAddress(sender, mint),
            associatedTokenAddress(recipient, mint),
          ],
        );
        return bank(state.accounts);
      },
      isBlockhashValid: () => bank(true),
      sendRawTransaction: forbidden,
    },
    preflight: {
      maxFeeLamports: "5000",
      allowDisclosure(verified, details) {
        state.events.push("allow");
        assert.equal(verified.hardwareVerified, true);
        assert.equal(verified.transfer.amount, amount);
        assert.deepEqual(details, { maxFeeLamports: "5000", simulate: true });
        return true;
      },
      rpc(method, params) {
        state.events.push(method);
        if (method === "getGenesisHash") return mainnet;
        assert.equal(params[1].minContextSlot, state.slot);
        if (method === "isBlockhashValid") return bank(true);
        if (method === "getFeeForMessage") {
          assert.equal(params[0], Buffer.from(message).toString("base64"));
          return bank(state.fee);
        }
        assert.equal(method, "simulateTransaction");
        const wire = Buffer.from(params[0], "base64");
        assert.deepEqual(
          wire.subarray(0, 65),
          Buffer.concat([Buffer.of(1), Buffer.alloc(64)]),
        );
        assert.deepEqual(wire.subarray(65), Buffer.from(message));
        assert.equal(params[1].replaceRecentBlockhash, false);
        assert.equal(params[1].sigVerify, false);
        return bank({ err: state.failure ?? null, fee: state.fee });
      },
    },
    confirm(verified) {
      state.events.push("confirm");
      assert.equal(verified.transfer.mint, mint);
      assert.equal(verified.transfer.recipient, recipient);
      assert.equal(verified.transfer.decimals, 6);
      assert.equal(verified.preflight.feeLamports, "5000");
      assert.equal(verified.preflight.simulated, true);
      state.afterConfirm?.();
      return true;
    },
    consume(value, expiresAt) {
      state.events.push("consume");
      if (value !== challenge || expiresAt <= Date.now() || state.used)
        return false;
      state.used = true;
      return true;
    },
  };
  return state;
}

test("USDC guard rejects incorrect payment terms or trust overrides before any request", async () => {
  const input = order();
  const malformed = [
    order(undefined, { format: "legacy" }),
    order(undefined, { mint: owner() }),
    order(undefined, { decimals: 9 }),
    { sender: owner() },
    { recipient: owner() },
    { recipient: input.sender },
    { transport: {} },
    { verifyHardware: () => true },
    { workerPin: nonce() },
    { genesisHash: mainnet },
    { mint },
    { decimals: 6 },
    { fetch: forbidden },
    { message: Uint8Array.of(1, ...new Uint8Array(64), ...input.message) },
    ...[
      0,
      1n,
      "0",
      "-1",
      "1.0",
      "1e6",
      "01000000",
      "999999",
      "1000001",
      "18446744073709551616",
    ].map((amount) => ({ amount })),
    ...[undefined, "short", "F".repeat(64)].map((challenge) => ({ challenge })),
  ];
  for (const patch of malformed)
    await assert.rejects(review({ ...input, ...patch }));
  // Message version, headers, token accounts, program, mint, instruction
  // count, authority, TransferChecked opcode, decimals and lookup count.
  for (const offset of [0, 1, 3, 37, 69, 101, 133, 197, 203, 205, 214, 215]) {
    const message = input.message.slice();
    message[offset] ^= 1;
    await assert.rejects(review({ ...input, message }));
  }
  const getter = {
    ...input,
    get amount() {
      return input.amount;
    },
  };
  await assert.rejects(review(getter));
  assert.equal(fixture.trust.mock.callCount(), 0);
  assert.equal(fixture.transport.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test("production USDC guard requests the pinned attestation only and cannot fall back", async () => {
  fetch.mock.mockImplementation(
    async () => new Response(null, { status: 503 }),
  );
  const input = order();
  await assert.rejects(pinnedReview(input, forbidden), /worker request failed/);
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://qavvi.xyz/api/solana/v1/tdx/attest");
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body), ["nonce"]);
  assert.match(body.nonce, /^[a-f0-9]{64}$/);
  assert.notEqual(body.nonce, input.challenge);
});

test("a USDC guard checks the original accounts and fee twice then signs exactly once", async (t) => {
  const s = await setup(t);
  const pending = review(s.input);
  s.input.message.fill(0);
  s.input.amount = "1";
  s.input.recipient = owner();
  const guard = await pending;
  assert.ok(Object.isFrozen(guard) && Object.isFrozen(guard.transfer));
  assert.ok(
    Object.isFrozen(guard.review.policy) &&
      Object.isFrozen(guard.review.capsule.evidence.receipt),
  );
  assert.equal(guard.transfer.amount, s.expected.amount);
  assert.equal(guard.review.policy.maxAmount, s.expected.amount);
  assert.equal(guard.review.policy.genesisHash, mainnet);
  assert.equal(guard.review.policy.kind, "spl-transfer");
  assert.equal(guard.review.policy.mint, mint);
  assert.equal(guard.review.challenge, s.expected.challenge);
  assert.equal(guard.workerPin, fixture.trust().workerPin);
  assert.deepEqual(s.events, []);
  const signing = guard.sign(s.options);
  s.options.connection.getMultipleAccountsInfoAndContext = forbidden;
  s.options.preflight.allowDisclosure = forbidden;
  s.options.preflight.rpc = forbidden;
  s.options.confirm = forbidden;
  await assert.rejects(guard.sign(s.options), /fresh payment review/);
  const signed = await signing;
  const checks = [
    "getGenesisHash",
    "isBlockhashValid",
    "getFeeForMessage",
    "simulateTransaction",
  ];
  assert.deepEqual(s.events, [
    "allow",
    "cluster",
    "accounts",
    ...checks,
    "confirm",
    "cluster",
    "accounts",
    "consume",
    ...checks,
    "sign",
  ]);
  assert.deepEqual(signed.subarray(65), s.expected.message);
  assert.ok(
    ed25519.verify(
      signed.subarray(1, 65),
      s.expected.message,
      s.options.account.publicKey,
    ),
  );
  await assert.rejects(guard.sign(s.options), /fresh payment review/);
  assert.equal(fetch.mock.callCount(), 0);
});

test("a rejected hardware quote never produces a USDC signer", async (t) => {
  const s = await setup(t);
  s.valid = false;
  await assert.rejects(review(s.input), /attestation/);
  assert.deepEqual(s.events, []);
});

for (const [reason, change, error] of [
  ["lost hardware trust", (s) => (s.valid = false), /attestation/],
  [
    "expired evidence",
    (s, g, t) => t.mock.method(Date, "now", () => g.expiresAt),
    /expired/,
  ],
  [
    "missing account reader",
    (s) => delete s.options.connection.getMultipleAccountsInfoAndContext,
    /connection/,
  ],
  [
    "simulation disabled",
    (s) => (s.options.preflight.simulate = false),
    /simulation is required/,
  ],
  [
    "denied disclosure",
    (s) => (s.options.preflight.allowDisclosure = async () => false),
    /disclosure/,
  ],
  [
    "wrong cluster",
    (s) => (s.options.connection.getGenesisHash = () => "devnet"),
    /network/,
  ],
  ["missing destination", (s) => (s.accounts[2] = null), /unavailable/],
  ["incorrect mint decimals", (s) => (s.accounts[0].data[44] = 5), /decimals/],
  ["different mint", (s) => (s.accounts[1].data[0] ^= 1), /mint or authority/],
  ["delegated source", (s) => (s.accounts[1].data[72] = 1), /delegated/],
  [
    "different token program",
    (s) => (s.accounts[2].owner = owner()),
    /classic SPL/,
  ],
  [
    "insufficient USDC",
    (s) => s.accounts[1].data.writeBigUInt64LE(999999n, 64),
    /Insufficient/,
  ],
  ["fee above cap", (s) => (s.fee = 5001), /fee/],
  ["failed simulation", (s) => (s.failure = "error"), /Simulation failed/],
  [
    "declined payment",
    (s) => (s.options.confirm = () => false),
    /not approved/,
  ],
  [
    "changed destination authority",
    (s) => (s.afterConfirm = () => (s.accounts[2].data[32] ^= 1)),
    /authority/,
  ],
  [
    "frozen source after approval",
    (s) => (s.afterConfirm = () => (s.accounts[1].data[108] = 2)),
    /frozen/,
  ],
  [
    "stale state after approval",
    (s) => (s.afterConfirm = () => (s.slot -= 10)),
    /slot/,
  ],
  [
    "failed second simulation",
    (s) => (s.afterConfirm = () => (s.failure = "error")),
    /Simulation failed/,
  ],
  [
    "account revoked during confirmation",
    (s) => (s.afterConfirm = () => (s.options.wallet.accounts = [])),
    /authorized/,
  ],
  ["previously claimed challenge", (s) => (s.used = true), /already used/],
]) {
  test("USDC guard blocks signing on " + reason, async (t) => {
    const s = await setup(t);
    const guard = await review(s.input);
    change(s, guard, t);
    await assert.rejects(guard.sign(s.options), error);
    await assert.rejects(guard.sign(s.options), /fresh payment review/);
    assert.ok(!s.events.includes("sign"));
    if (reason === "denied disclosure" || reason === "lost hardware trust")
      assert.deepEqual(s.events, []);
  });
}

test("USDC rejects altered wallet bytes and invalid signatures", async (t) => {
  for (const [offset, error] of [
    [65 + 206, /changed/],
    [1, /signature/],
  ]) {
    const s = await setup(t);
    const guard = await review(s.input);
    s.edit = (wire) => (wire[offset] ^= 1);
    await assert.rejects(guard.sign(s.options), error);
    await assert.rejects(guard.sign(s.options), /fresh payment review/);
  }
});

test("guard-produced evidence reconciles one synthetic USDC checkout without submission", async (t) => {
  const s = await setup(t);
  s.options.preflight.simulate = true;
  const guard = await review(s.input);
  const signed = await guard.sign(s.options);
  const signature = bs58.encode(signed.subarray(1, 65));
  const { message, challenge, amount, sender, recipient } = s.expected;
  const row = (accountIndex, owner, amount) => ({
    accountIndex,
    owner,
    mint,
    programId: TOKEN_PROGRAM_ID,
    uiTokenAmount: { amount, decimals: 6 },
  });
  const record = {
    slot: 240,
    version: 0,
    transaction: [Buffer.from(signed).toString("base64"), "base64"],
    meta: {
      err: null,
      fee: 5000,
      preBalances: [80000, 2039280, 2039280, 1, 1461600],
      postBalances: [75000, 2039280, 2039280, 1, 1461600],
      preTokenBalances: [row(1, sender, amount), row(2, recipient, "0")],
      postTokenBalances: [row(1, sender, "0"), row(2, recipient, amount)],
    },
  };
  fetch.mock.mockImplementation(async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    const { id, method, params } = JSON.parse(init.body);
    if (method !== "getGenesisHash") {
      assert.equal(method, "getTransaction");
      assert.equal(params[0], signature);
      assert.equal(params[1].commitment, "finalized");
    }
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: method === "getGenesisHash" ? mainnet : record,
    });
  });
  const receipt = t.mock.fn(
    (payment) =>
      payment.challenge === challenge && payment.signature === signature,
  );
  const options = {
    sender,
    recipient,
    amount,
    expectedMessage: message,
    expectedSignature: signature,
    expectedChallenge: challenge,
    maxFeeLamports: "5000",
    review: structuredClone(guard.review),
    claim: receipt,
  };
  const result = await claim(options);
  assert.equal(result.amount, amount);
  assert.equal(result.fee, 5000);
  record.meta.postTokenBalances[1].uiTokenAmount.amount = "999999";
  await assert.rejects(claim(options), /Token balances/);
  assert.equal(receipt.mock.callCount(), 1);
  assert.equal(s.events.filter((event) => event === "sign").length, 1);
});
