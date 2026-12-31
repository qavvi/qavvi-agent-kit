import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { Socket } from "node:net";
import { beforeEach, test } from "node:test";
import bs58 from "bs58";
import { createTokenTransferMessage, createTransferMessage } from "qavvi-agent-kit/solana";
import { fixture, selectFixture } from "../scripts/order-contention/fixtures.mjs";
import { createSettlementWitness } from "../src/capsules/settlement-witness.js";
import { mainnetGenesis } from "../src/capsules/devnet-rpc.js";
import { usdcMint } from "../src/capsules/usdc-terms.js";

// Exercise successful SDK results, replacing hardware trust only in this
// process. Both RPC responses are local and all sockets are forbidden.
const fixtureURL = new URL("../scripts/order-contention/fixtures.mjs", import.meta.url);
const hook = registerHooks({
  resolve(name, context, next) {
    if (name === "./payment-trust.js" &&
        /\/capsules\/(payment|usdc)-settlement\.js$/.test(context.parentURL))
      return { url: fixtureURL.href, shortCircuit: true };
    return next(name, context);
  },
});
const { verifyMainnetPayment } = await import("../src/capsules/payment-settlement.js");
const { verifyMainnetUsdcPayment } = await import("../src/capsules/usdc-settlement.js");
hook.deregister();

const origin = "https://alternate.example";
const stopped = state => ({ state, authorizesCredit: false });

beforeEach(t => {
  const network = t.mock.method(Socket.prototype, "connect", () => { throw Error("No network"); });
  t.after(() => assert.equal(network.mock.callCount(), 0));
});

async function checkout(t, asset) {
  const sol = asset === "SOL";
  let payment;
  const { proof } = await fixture({
    async create({ id, asset, ...terms }) {
      const common = { ...terms, recentBlockhash: mainnetGenesis, format: "v0" };
      const message = sol ? createTransferMessage(common)
        : createTokenTransferMessage({ ...common, mint: usdcMint, decimals: 6 });
      const challenge = "f".repeat(64);
      payment = { ...terms, expectedMessage: message, expectedChallenge: challenge };
      return { payment: { message, challenge }, signBy: Date.now() + 60_000 };
    },
  }, sol ? 0 : 1, true);
  selectFixture(proof.pin);
  payment.review = proof.input.review;
  payment.expectedSignature = proof.input.signature;
  const primary = t.mock.method(globalThis, "fetch", async (_, init) => {
    const { method, id, jsonrpc } = JSON.parse(init.body);
    const result = method === "getGenesisHash" ? mainnetGenesis : proof.record;
    return Response.json({ jsonrpc, id, result });
  });
  const verify = sol ? verifyMainnetPayment : verifyMainnetUsdcPayment;
  const verified = await verify(payment);
  assert.equal(primary.mock.callCount(), 2);
  t.after(() => assert.equal(primary.mock.callCount(), 2, "witness repeated the primary read"));
  return { input: { asset, payment, verified }, record: proof.record };
}

test("accept only the configured origin and reader, without disclosing private input", () => {
  const read = () => {};
  for (const config of [
    null, { origin, read: null }, { origin, read, endpoint: "private" },
    { origin, get read() { throw Error("private"); } },
    { origin: "https://user:private@alternate.example", read },
    { origin: "https://api.mainnet.solana.com.:444", read },
    { origin: "https://api.mainnet-beta.solana.com", read },
    { origin: "https://alternate.example/#private", read },
  ]) assert.throws(() => createSettlementWitness(config), {
    message: "Configure a separate HTTPS mainnet reader on the server.",
  });
});

for (const asset of ["SOL", "USDC"]) {
  test(asset + " compares saved facts without repeating primary verification or sending private terms", async t => {
    const { input, record } = await checkout(t, asset);
    const calls = [];
    const witness = createSettlementWitness({ origin, read(method, params, options) {
      assert.deepEqual(Object.keys(options), ["signal"]);
      assert.ok(options.signal instanceof AbortSignal);
      calls.push([method, params]);
      return method === "getGenesisHash" ? mainnetGenesis : record;
    } });
    const verified = { ...input.verified };
    const pending = witness({ ...input, verified });
    verified.slot++;
    input.payment.expectedMessage.fill(0);
    input.payment.review = null;
    const result = await pending;
    assert.ok(Object.isFrozen(result));
    assert.deepEqual(result, {
      state: "matched", asset, slot: record.slot, feeLamports: String(record.meta.fee),
      authorizesCredit: false,
    });
    assert.deepEqual(calls, [
      ["getGenesisHash", []],
      ["getTransaction", [input.verified.signature,
        { commitment: "finalized", encoding: "base64", maxSupportedTransactionVersion: 0 }]],
    ]);
  });

  test(asset + " checks the second reader's transaction labels and rejects RPC envelope fields", async t => {
    const { input, record } = await checkout(t, asset);
    const { signature } = input.verified;
    const other = bs58.encode(new Uint8Array(64).fill(1));
    const matching = { ...record, signature, transactionId: signature };
    const observe = response => createSettlementWitness({ origin, read(method) {
      return method === "getGenesisHash" ? mainnetGenesis : response;
    } })(input);

    assert.deepEqual(await observe(matching), {
      state: "matched", asset, slot: record.slot, feeLamports: String(record.meta.fee),
      authorizesCredit: false,
    });
    for (const update of [
      { transactionId: other }, { signature: other },
      { jsonrpc: "2.0" }, { result: record }, { error: null },
      { meta: Object.defineProperty({ ...record.meta }, "error", { value: "failed" }) },
    ]) {
      const result = await observe({ ...matching, ...update });
      assert.ok(Object.isFrozen(result));
      assert.deepEqual(result, stopped("disagreement"), Object.keys(update)[0]);
    }
  });

  test(asset + " checks primary bindings and exact shape before disclosing a signature", async t => {
    const { input } = await checkout(t, asset);
    let reads = 0;
    const witness = createSettlementWitness({ origin, read() { reads++; } });
    const { payment, verified } = input;
    const units = asset === "SOL" ? "lamports" : "amount";
    const changed = [
      { ...input, reader: origin },
      { ...input, asset: "other" },
      ...[
        { hardwareVerified: false }, { network: "devnet" }, { slot: 0 }, { fee: 0 },
        { fee: 5001 }, { signature: "invalid" }, { [units]: "1" }, { recipient: payment.sender },
        { kind: "other" }, { extra: true },
        ...(asset === "SOL" ? [] : [{ decimals: 9 }, { mint: payment.sender }, { source: payment.sender }]),
      ].map(update => ({ ...input, verified: { ...verified, ...update } })),
      ...[
        { expectedChallenge: "c".repeat(64) }, { [units]: "1" }, { maxFeeLamports: "4999" },
        { review: { ...payment.review, message: "" } },
        { review: { ...payment.review, capsule: null } },
        { review: { ...payment.review, policy: { ...payment.review.policy, recipient: payment.sender } } },
      ].map(update => ({ ...input, payment: { ...payment, ...update } })),
    ];
    for (const value of changed) {
      const result = await witness(value);
      assert.ok(Object.isFrozen(result));
      assert.deepEqual(result, stopped("disagreement"));
    }
    assert.equal(reads, 0);
  });
}

test("a stalled second record is cancelled without leaking diagnostics or repeating the lookup", async t => {
  const { input } = await checkout(t, "SOL");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const started = Promise.withResolvers();
  let calls = 0;
  const witness = createSettlementWitness({ origin, read(method, params, { signal }) {
    calls++;
    if (method === "getGenesisHash") return mainnetGenesis;
    started.resolve(signal);
    return new Promise(() => {});
  } });
  const pending = witness(input);
  const signal = await started.promise;
  t.mock.timers.tick(10_001);
  const result = await pending;
  assert.deepEqual(result, stopped("secondary_unavailable"));
  assert.ok(Object.isFrozen(result));
  assert.equal(signal.aborted, true);
  assert.equal(calls, 2);
});
