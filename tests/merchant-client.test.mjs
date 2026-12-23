// Exercise the Web Request and Wallet Standard boundaries independently of
// hardware. merchant-rehearsal.test.mjs runs both real guards with LiteSVM.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { registerHooks } from "node:module";
import { after, beforeEach, test } from "node:test";
import bs58 from "bs58";

const origin = "https://shop.example";
const csrf = "b".repeat(64);
const challenge = "c".repeat(64);
const feature = "solana:signTransaction";
const chain = "solana:mainnet";
const bytes = (size, n) => new Uint8Array(size).fill(n);
const signature = bs58.encode(bytes(64, 7));
const stopped = { code: "CHECK_STATUS" };
const headers = { "cache-control": "private, no-store", "content-type": "application/json" };
const json = (value, status = 200) => Response.json(value, { status, headers });
const sdk =
  "data:text/javascript," +
  encodeURIComponent(`
  export const mock={};
  export const reviewMainnetPayment=input=>mock.guard("SOL",input);
  export const reviewMainnetUsdcPayment=input=>mock.guard("USDC",input);
  export const unlockPaymentRecovery=input=>mock.unlock("SOL",input);
  export const unlockUsdcPaymentRecovery=input=>mock.unlock("USDC",input);
`);
const { mock } = await import(sdk);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (["qavvi-agent-kit/solana/payment", "qavvi-agent-kit/solana/usdc"].includes(id))
      return { shortCircuit: true, url: sdk };
    return next(id, context);
  },
});
const { createMerchantClient } = await import("../examples/solana/merchant/client.mjs");
hooks.deregister();
const original = Object.getOwnPropertyDescriptor(globalThis, "location");
after(() => {
  if (original) Object.defineProperty(globalThis, "location", original);
  else delete globalThis.location;
});
beforeEach((t) => {
  Object.defineProperty(globalThis, "location", { configurable: true, value: { origin } });
  t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network request"));
});

function fixture(asset = "SOL") {
  const key = asset === "SOL" ? "lamports" : "amount";
  const size = asset === "SOL" ? 152 : 216;
  const id = "order-1";
  const now = Date.now();
  const sender = bs58.encode(bytes(32, 2)),
    recipient = bs58.encode(bytes(32, 3));
  const message = bytes(size, 128);
  const expected = {
    id,
    asset,
    sender,
    recipient,
    [key]: "25000",
    maxFeeLamports: "5100",
    slotWindow: { firstSlot: 20, lastSlot: 29 },
  };
  const dates = { signBy: now + 60_000, settleBy: now + 300_000, firstSlot: 21, lastSlot: 28 };
  const payment = {
    sender,
    recipient,
    [key]: "25000",
    message: Buffer.from(message).toString("base64"),
    challenge,
  };
  const create = { id, asset, maxFeeLamports: "5100", payment, ...dates };
  const status = { id, asset, state: "pending", ...dates };
  const receipt = {
    id,
    asset,
    state: "paid",
    signature,
    slot: 22,
    fee: 5000,
    creditedAt: now + 1,
    transactionUrl: "https://explorer.solana.com/tx/" + signature,
  };
  const reconcile = {
    id,
    asset,
    state: "pending",
    slot: 22,
    fee: 5000,
    matched: true,
    authorizesCredit: false,
  };
  const consume = { consumed: true };
  const responses = { create, consume, status, receipt, claim: receipt, reconcile };
  const calls = [],
    prompts = [],
    reviews = [];
  const review = Object.freeze({ opening: "sensitive-test-value", challenge });
  const state = { active: true };
  const factory = () => createMerchantClient({ expected, csrf, isCurrent: () => state.active });
  const account = {
    address: sender,
    publicKey: bytes(32, 2),
    features: [feature],
    chains: [chain],
  };
  const wallet = {
    version: "1.0.0",
    accounts: [account],
    chains: [chain],
    features: {
      [feature]: {
        version: "1.0.0",
        supportedTransactionVersions: [0],
        signTransaction(input) {
          prompts.push(input);
          const signedTransaction = input.transaction.slice();
          signedTransaction.set(bytes(64, 7), 1);
          return [{ signedTransaction }];
        },
      },
    },
  };
  const options = {
    wallet,
    account,
    connection: {},
    preflight: { rpc: () => {}, allowDisclosure: () => true },
    confirm: () => true,
  };
  mock.guard = async (kind, input) => {
    reviews.push({ kind, input });
    const expiresAt = now + 45_000;
    return {
      expiresAt,
      review,
      async sign({ preflight, confirm, consume, wallet }) {
        assert.equal(preflight.maxFeeLamports, expected.maxFeeLamports);
        assert.equal(await preflight.allowDisclosure({}, {}), true);
        assert.equal(
          await confirm({
            hardwareVerified: true,
            transfer: input,
            preflight: { simulated: true, feeLamports: "5000" },
          }),
          true,
        );
        assert.equal(await consume(challenge, expiresAt), true);
        const unsigned = Uint8Array.of(1, ...bytes(64, 0), ...message);
        const [result] = await wallet.features[feature].signTransaction({
          transaction: unsigned,
          account,
          chain,
        });
        return result.signedTransaction;
      },
    };
  };
  fetch.mock.mockImplementation(async (url, init) => {
    const action = url.split("/").at(-1);
    calls.push({ action, url, init, payload: JSON.parse(init.body) });
    if (state.onFetch) {
      const intercepted = await state.onFetch(action, init);
      if (intercepted) return intercepted;
    }
    return json(responses[action], action === "create" ? 201 : 200);
  });
  return {
    expected,
    payment,
    create,
    consume,
    status,
    receipt,
    reconcile,
    id,
    key,
    message,
    review,
    calls,
    prompts,
    reviews,
    options,
    state,
    factory,
    client: factory(),
  };
}

for (const asset of ["SOL", "USDC"]) {
  test(
    asset + " signs once, then requires separate disclosure for each manual action",
    async () => {
      const s = fixture(asset);
      const first = s.client.sign(s.options);
      await assert.rejects(s.client.sign(s.options), stopped);
      const signed = await first;
      assert.deepEqual(s.reviews, [{ kind: asset, input: { ...s.payment, message: s.message } }]);
      assert.equal(signed.signature, signature);
      assert.equal(signed.review, s.review);
      assert.equal(s.prompts.length, 1);
      assert.deepEqual(
        s.calls.map((c) => c.action),
        ["create", "consume", "status"],
      );
      assert.deepEqual(s.calls[0].payload, { id: s.id });
      assert.deepEqual(s.calls[1].payload, {
        id: s.id,
        challenge,
        expiresAt: s.create.signBy - 15_000,
      });
      assert.deepEqual(s.calls[2].payload, { id: s.id });
      await assert.rejects(s.client.sign(s.options), stopped);
      await assert.rejects(s.client.claim(), stopped);
      await assert.rejects(
        s.client.claim(() => 1),
        stopped,
      );
      await assert.rejects(
        s.client.reconcile(() => false),
        stopped,
      );
      assert.equal(s.calls.length, 3);
      const consents = [];
      const allow = async (data) => {
        consents.push(data);
        return true;
      };
      const checking = s.client.reconcile(allow);
      await assert.rejects(s.client.claim(allow), stopped);
      assert.deepEqual(await checking, s.reconcile);
      assert.deepEqual(await s.client.claim(allow), s.receipt);
      assert.deepEqual(
        consents,
        ["reconcile", "claim"].map((action) => ({
          action,
          id: s.id,
          asset,
          recipient: s.expected.recipient,
          [s.key]: "25000",
        })),
      );
      for (const { payload } of s.calls.slice(3))
        assert.deepEqual(payload, { id: s.id, review: s.review, signature });
      assert.deepEqual(await s.factory().receipt(signature), s.receipt);
      for (const { action, url, init } of s.calls) {
        assert.equal(url, origin + "/payments/" + action);
        assert.equal(init.method, "POST");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.mode, "same-origin");
        assert.equal(init.cache, "no-store");
        assert.equal(init.redirect, "error");
        assert.equal(init.referrerPolicy, "strict-origin");
        assert.equal(init.headers["X-CSRF-Token"], csrf);
      }
    },
  );
}

function recoveryFixture(asset, late = false) {
  const s = fixture(asset);
  const { sender, recipient, maxFeeLamports } = s.expected;
  const cap = asset === "SOL" ? "maxLamports" : "maxAmount";
  if (late) {
    s.status.state = s.reconcile.state = "reconcile";
    s.status.signBy -= 310_000;
    s.status.settleBy -= 310_000;
  }
  const { signBy, settleBy, firstSlot, lastSlot } = s.status;
  const receipt = { issuedAt: signBy - 58_000, expiresAt: signBy - 15_000 };
  const saved = {
    ...s.review,
    message: s.payment.message,
    policy: { sender, recipient, [cap]: s.expected[s.key] },
    capsule: { evidence: { receipt } },
  };
  const hash = (text) => createHash("sha256").update(text).digest("hex");
  const recoveryDigest = hash(JSON.stringify([
    "qavvi-order-recovery-v1", hash(challenge), saved.message, maxFeeLamports,
    receipt.expiresAt, signBy, settleBy, firstSlot, lastSlot,
  ]));
  const binding = { ...s.status, recoveryDigest };
  const input = { archive: { ciphertext: "local-only" }, passphrase: "local only" };
  mock.unlock = async (kind, options) => {
    assert.equal(kind, asset);
    assert.deepEqual(options, input);
    return { signature, review: saved };
  };
  s.state.onFetch = (action) => action === "recovery" ? json(binding) : undefined;
  return { ...s, cap, saved, binding, input };
}

for (const asset of ["SOL", "USDC"]) {
  test(asset + " rejects mismatched recovery evidence before sharing or signing", async () => {
    for (const change of [
      (s) => (s.saved.policy.sender = s.expected.recipient),
      (s) => (s.saved.policy.recipient = s.expected.sender),
      (s) => (s.saved.policy[s.cap] = "24999"),
      (s) => (s.saved.challenge = "a".repeat(64)),
      (s) => (s.saved.message = s.saved.message.slice(1)),
      (s) => s.saved.capsule.evidence.receipt.expiresAt++,
      (s) => (s.binding.id = "different"),
      (s) => (s.binding.asset = asset === "SOL" ? "USDC" : "SOL"),
      (s) => (s.binding.state = "paid"),
      (s) => (s.binding.state = "open"),
      (s) => s.binding.lastSlot--,
      (s) => delete s.binding.recoveryDigest,
      (s) => (s.input.wallet = s.options.wallet),
      (s) => (s.state.active = false),
    ]) {
      const s = recoveryFixture(asset);
      change(s);
      await assert.rejects(s.client.resume(s.input), stopped);
      await assert.rejects(s.client.sign(s.options), stopped);
      await assert.rejects(s.client.claim(() => true), stopped);
      await assert.rejects(s.client.reconcile(() => true), stopped);
      assert.equal(s.prompts.length, 0);
      for (const call of s.calls) {
        assert.equal(call.action, "recovery");
        assert.deepEqual(call.payload, { id: s.id });
      }
    }
    const s = recoveryFixture(asset);
    s.expected.maxFeeLamports = "6000";
    await assert.rejects(s.factory().resume(s.input), stopped);
  });

  test(asset + " rechecks the order after consent and restricts late recovery to reconciliation", async () => {
    const s = recoveryFixture(asset);
    const resuming = s.client.resume(s.input);
    await assert.rejects(s.client.sign(s.options), stopped);
    assert.deepEqual(await resuming, s.status);
    await assert.rejects(s.client.claim(() => {
      s.binding.recoveryDigest = "a".repeat(64);
      return true;
    }), stopped);
    assert.deepEqual(s.calls.map((c) => c.action), ["recovery", "recovery"]);
    const late = recoveryFixture(asset, true);
    assert.deepEqual(await late.client.resume(late.input), late.status);
    await assert.rejects(late.client.claim(() => true), stopped);
    await assert.rejects(late.client.reconcile(() => false), stopped);
    assert.equal(late.calls.length, 1);
    assert.deepEqual(await late.client.reconcile(() => true), late.reconcile);
    assert.deepEqual(late.calls.map((c) => c.action), ["recovery", "recovery", "reconcile"]);
    assert.deepEqual(late.calls.at(-1).payload, { id: late.id, review: late.saved, signature });
    assert.equal(late.prompts.length, 0);
  });
}

test("untrusted terms, malformed messages, stale or disjoint windows stop before review", async () => {
  for (const change of [
    (s) => (s.create.id = "other"),
    (s) => (s.create.asset = "USDC"),
    (s) => (s.create.maxFeeLamports = "5200"),
    (s) => (s.payment.lamports = "24999"),
    (s) => (s.payment.sender = s.payment.recipient),
    (s) => (s.payment.recipient = s.payment.sender),
    (s) => (s.payment.message += "="),
    (s) => (s.payment.challenge = "c".repeat(63)),
    (s) => (s.create.signBy -= 60001),
    (s) => (s.create.settleBy += 500),
    (s) => (s.create.firstSlot = 19),
    (s) => (s.create.lastSlot = 30),
    (s) => (s.create.privateKey = "x"),
  ]) {
    const s = fixture();
    change(s);
    await assert.rejects(s.client.sign(s.options), stopped);
    assert.equal(s.reviews.length, 0);
    assert.equal(s.prompts.length, 0);
  }
  const s = fixture("USDC");
  s.payment.amount = "0";
  await assert.rejects(s.client.sign(s.options), stopped);
  assert.equal(s.reviews.length, 0);
});

test("a changed order, session, wallet or reservation cannot reach the signing prompt", async () => {
  for (const change of [
    (s) => (s.options.preflight.allowDisclosure = () => false),
    (s) => (s.options.confirm = () => false),
    (s) =>
      (s.options.confirm = () => {
        s.expected.lamports = "12";
        return true;
      }),
    (s) =>
      (s.options.confirm = () => {
        s.state.active = false;
        return true;
      }),
    (s) => (s.consume.consumed = "true"),
    (s) => (s.status.state = "paid"),
    (s) => s.status.lastSlot--,
    (s) =>
      (s.state.onFetch = (action) => {
        if (action === "consume") s.state.active = false;
      }),
    (s) =>
      (s.state.onFetch = (action) => {
        if (action === "status") s.options.wallet.accounts = [];
      }),
    (s) =>
      (s.state.onFetch = (action) => {
        if (action === "status") s.state.active = false;
      }),
  ]) {
    const s = fixture();
    change(s);
    await assert.rejects(s.client.sign(s.options), stopped);
    assert.equal(s.prompts.length, 0);
  }
});

test("invalid merchant context never sends a credential", async () => {
  const { expected } = fixture();
  const base = { expected, csrf, isCurrent: () => true };
  for (const invalid of [
    { csrf: "x" },
    { isCurrent: null },
    { expected: { ...expected, maxFeeLamports: "0" } },
    { expected: { ...expected, lamports: "01" } },
    { expected: { ...expected, slotWindow: { firstSlot: 1, lastSlot: 301 } } },
    { expected: { ...expected, recipient: expected.sender } },
    { expected: { ...expected, sender: "bad" } },
  ])
    assert.throws(() => createMerchantClient({ ...base, ...invalid }));
  await assert.rejects(
    createMerchantClient({ ...base, isCurrent: async () => true }).status(),
    stopped,
  );
  globalThis.location.origin = "http://shop.example";
  assert.throws(() => createMerchantClient(base));
  assert.equal(fetch.mock.callCount(), 0);
});

test("unknown outcomes surface status and never retry automatically", async () => {
  const s = fixture();
  s.state.onFetch = (action) => {
    if (action === "consume") throw Error("sensitive diagnostics");
  };
  await assert.rejects(s.client.sign(s.options), stopped);
  assert.equal(s.prompts.length, 0);
  assert.deepEqual(
    s.calls.map((c) => c.action),
    ["create", "consume"],
  );
  assert.deepEqual(await s.client.status(), s.status);
  await assert.rejects(s.client.sign(s.options), stopped);
  assert.equal(s.calls.length, 3);
  const fresh = fixture();
  await fresh.client.sign(fresh.options);
  fresh.state.onFetch = () => json({ error: "not_finalized" }, 202);
  await assert.rejects(
    fresh.client.claim(() => true),
    { code: "QAVVI_NOT_FINALIZED" },
  );
  fresh.state.onFetch = () => json({ error: "check_status" }, 409);
  await assert.rejects(
    fresh.client.claim(() => true),
    stopped,
  );
  fresh.state.onFetch = () => json({ error: "not_finalized", extra: "unexpected" }, 202);
  await assert.rejects(
    fresh.client.claim(() => true),
    stopped,
  );
  fresh.state.onFetch = undefined;
  assert.deepEqual(await fresh.client.receipt(signature), fresh.receipt);
  assert.equal(fresh.prompts.length, 1);
});

test("second-provider outcomes stay distinct and never trigger a retry or new signature", async () => {
  for (const asset of ["SOL", "USDC"]) {
    const s = fixture(asset);
    await s.client.sign(s.options);
    for (const action of ["claim", "reconcile"]) {
      for (const [status, error, code] of [
        [503, "settlement_unavailable", "QAVVI_SETTLEMENT_UNAVAILABLE"],
        [409, "settlement_disagreement", "QAVVI_SETTLEMENT_DISAGREEMENT"],
      ]) {
        const before = s.calls.length;
        s.state.onFetch = () => json({ error }, status);
        await assert.rejects(s.client[action](() => false), stopped);
        assert.equal(s.calls.length, before);
        await assert.rejects(s.client[action](() => true), { code });
        assert.deepEqual(s.calls.slice(before).map((call) => call.action), [action]);
        await assert.rejects(s.client.sign(s.options), stopped);
        assert.equal(s.prompts.length, 1);
      }
    }
  }
});

test("only exact settlement responses carry provider outcomes", async () => {
  const s = fixture();
  await s.client.sign(s.options);
  const error = "settlement_disagreement";
  const privateText = s.review.opening;
  for (const invalid of [
    () => json({ error }, 503),
    () => json({ error: "settlement_unavailable" }, 409),
    () => json({ error: privateText }, 409),
    () => json({ error, detail: privateText }, 409),
    () => {
      throw Object.assign(Error(privateText), { code: "QAVVI_SETTLEMENT_DISAGREEMENT" });
    },
  ]) {
    s.state.onFetch = invalid;
    await assert.rejects(
      s.client.claim(() => true),
      (e) => e.code === "CHECK_STATUS" && !e.stack.includes(privateText) && !e.cause,
    );
  }
  s.state.onFetch = () => json({ error }, 409);
  await assert.rejects(s.client.status(), stopped);
  await assert.rejects(s.client.receipt(signature), stopped);
  s.state.onFetch = () => {
    s.state.active = false;
    return json({ error }, 409);
  };
  await assert.rejects(s.client.reconcile(() => true), stopped);
});

test("settlement allows time for both readers and aborts a stalled disclosure once", async (t) => {
  const s = fixture();
  await s.client.sign(s.options);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  s.state.onFetch = (_, init) => {
    started.resolve(init.signal);
    return new Promise(() => {});
  };
  const before = s.calls.length;
  const waiting = s.client.claim(() => true);
  const signal = await started.promise;
  t.mock.timers.tick(20_001);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(40_000);
  await assert.rejects(waiting, stopped);
  assert.equal(signal.aborted, true);
  assert.equal(s.calls.length, before + 1);
  assert.equal(s.prompts.length, 1);
});

test("do not expose evidence after a session change during consent", async () => {
  const s = fixture();
  await s.client.sign(s.options);
  await assert.rejects(
    s.client.claim(async () => {
      s.state.active = false;
      return true;
    }),
    stopped,
  );
  assert.equal(s.calls.length, 3);
});

test("tampered receipts, false credit claims and private diagnostics are rejected", async () => {
  const s = fixture();
  await s.client.sign(s.options);
  const alternate = bs58.encode(bytes(64, 9));
  await assert.rejects(s.client.receipt(alternate), stopped);
  assert.equal(s.calls.length, 3);
  for (const side of [
    { transactionUrl: "https://untrusted.example/tx/" + signature },
    { signature: alternate },
    { fee: 5001 },
    { slot: 20 },
    { creditedAt: Date.now() + 10000 },
    { success: true },
  ]) {
    s.state.onFetch = () => json({ ...s.receipt, ...side });
    await assert.rejects(
      s.client.claim(() => true),
      stopped,
    );
  }
  for (const side of [{ matched: false }, { authorizesCredit: true }, { state: "open" }]) {
    s.state.onFetch = () => json({ ...s.reconcile, ...side });
    await assert.rejects(
      s.client.reconcile(() => true),
      stopped,
    );
  }
  s.state.onFetch = () => {
    throw Error("sensitive-test-value");
  };
  await assert.rejects(
    s.client.status(),
    (error) =>
      error.code === "CHECK_STATUS" &&
      !error.stack.includes("sensitive-test-value") &&
      !error.cause,
  );
});

test("bounded same-origin JSON with no redirects, stale caches or duplicate keys", async () => {
  const s = fixture();
  const body = JSON.stringify(s.status);
  for (const invalid of [
    () => new Response(body, { headers: { "content-type": "application/json" } }),
    () => new Response(body, { headers: { ...headers, age: "1" } }),
    () => new Response(body, { headers: { ...headers, "content-length": "2" } }),
    () => new Response(body, { headers: { ...headers, "content-length": "9999" } }),
    () => new Response(body, { headers: { ...headers, "content-type": "text/html" } }),
    () => new Response(body.replace("{", '{ "state":"open",'), { headers }),
    () => new Response(body + " ".repeat(4096), { headers }),
    () => Object.defineProperty(json(s.status), "redirected", { value: true }),
    () =>
      Object.defineProperty(json(s.status), "url", {
        value: "https://other.example/payments/status",
      }),
    () => json({ ...s.status, state: "unsupported" }),
  ]) {
    s.state.onFetch = invalid;
    await assert.rejects(s.client.status(), stopped);
  }
});

test("aborts a stalled response without reissuing the request", async (t) => {
  const s = fixture();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  s.state.onFetch = () => new Promise(() => {});
  const waiting = s.client.status();
  t.mock.timers.tick(12_001);
  await assert.rejects(waiting, stopped);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].init.signal.aborted, true);
});
