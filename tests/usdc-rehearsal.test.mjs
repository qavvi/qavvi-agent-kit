import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createRequire, registerHooks } from "node:module";
import { beforeEach, test } from "node:test";
import { createSolanaWorker } from "../src/capsules/solana.js";
import { rehearseUsdcPayment } from "../cli/usdc-rehearsal.mjs";

const load = createRequire(import.meta.url);
let skip = false;
try {
  load.resolve("litesvm");
  load.resolve("@solana/kit");
} catch {
  skip = "Install litesvm@1.6.4 and @solana/kit@8.7.0 to run the rehearsal.";
}

// Keep the guard and both signature checks real. Replace only the hardware
// evidence verifier and transport with a local test worker.
const subject = new URL("../src/capsules/usdc-guard.js?vm", import.meta.url);
const mock =
  "data:text/javascript," +
  encodeURIComponent(`
  export const settings = {};
  export const paymentTrust = () => settings.trust;
  export const paymentTransport = () => settings.worker;
`);
const { settings } = await import(mock);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === "./payment-trust.js" && context.parentURL === subject.href)
      return { shortCircuit: true, url: mock };
    return next(id, context);
  },
});
const { reviewMainnetUsdcPayment: review } = await import(subject);
hooks.deregister();

beforeEach(async (t) => {
  t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
  settings.worker = await createSolanaWorker({
    walletPolicy: true,
    seed: randomBytes(32),
    attest: (bytes) => bytes,
  });
  settings.trust = {
    workerPin: settings.worker.fingerprint,
    verifyHardware: ({ quote, reportData }) =>
      Buffer.from(quote).equals(reportData),
  };
  t.after(() => settings.worker.close());
});

test(
  "LiteSVM executes an exact USDC transfer locally with signature checks enabled",
  { skip },
  async (t) => {
    const { LiteSVM } = load("litesvm");
    const simulate = t.mock.method(LiteSVM.prototype, "simulateTransaction");
    const send = t.mock.method(LiteSVM.prototype, "sendTransaction");
    const sig = t.mock.method(LiteSVM.prototype, "withSigverify");
    const result = await rehearseUsdcPayment(review);
    assert.deepEqual(result, {
      scope: "local-usdc-rehearsal",
      hardwareReview: "Intel TDX / ML-DSA-65",
      wallet: "disposable local Ed25519 signer",
      execution: "LiteSVM",
      amount: "1000000",
      decimals: 6,
      feeLamports: 5000,
      simulations: 2,
      signatureMatches: true,
      balanceChangesVerified: true,
      submittedToNetwork: false,
      mainnetSettlementVerified: false,
    });
    assert.equal(simulate.mock.callCount(), 2);
    assert.equal(send.mock.callCount(), 1);
    assert.deepEqual(
      sig.mock.calls.map((call) => call.arguments[0]),
      [true, false, true, false, true],
    );
    assert.equal(fetch.mock.callCount(), 0);
  },
);

test(
  "failed USDC review stops before simulation or execution",
  { skip },
  async (t) => {
    const { LiteSVM } = load("litesvm");
    const simulate = t.mock.method(LiteSVM.prototype, "simulateTransaction");
    const send = t.mock.method(LiteSVM.prototype, "sendTransaction");
    settings.trust.verifyHardware = () => false;
    await assert.rejects(rehearseUsdcPayment(review), /attestation/);
    assert.equal(simulate.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
    assert.equal(fetch.mock.callCount(), 0);
  },
);

test(
  "the local VM rejects a damaged signature after both unsigned simulations",
  { skip },
  async (t) => {
    const { LiteSVM, FailedTransactionMetadata } = load("litesvm");
    const send = t.mock.method(LiteSVM.prototype, "sendTransaction");
    await assert.rejects(
      rehearseUsdcPayment(async (input) => {
        const guard = await review(input);
        return {
          async sign(options) {
            const wire = await guard.sign(options);
            wire[1] ^= 1;
            return wire;
          },
        };
      }),
      /local USDC rehearsal failed/,
    );
    assert.equal(send.mock.callCount(), 1);
    assert.ok(send.mock.calls[0].result instanceof FailedTransactionMetadata);
    assert.equal(fetch.mock.callCount(), 0);
  },
);

for (const field of [
  "token credit",
  "token debit",
  "fee debit",
  "mint authority",
]) {
  test(
    "local rehearsal rejects an inconsistent " + field,
    { skip },
    async (t) => {
      const { LiteSVM } = load("litesvm");
      const send = t.mock.method(LiteSVM.prototype, "sendTransaction");
      const original = LiteSVM.prototype.getAccount;
      let edited = false;
      t.mock.method(LiteSVM.prototype, "getAccount", function (address) {
        const value = original.call(this, address);
        if (!send.mock.callCount()) return value;
        if (
          value.data.length === 165 &&
          field.startsWith("token") &&
          Buffer.from(value.data).readBigUInt64LE(64) ===
            (field === "token credit" ? 1_125_000n : 750_000n)
        ) {
          value.data[64] ^= 1;
          edited = true;
        }
        if (field === "fee debit" && value.data.length === 0) {
          edited = true;
          return { ...value, lamports: value.lamports - 1n };
        }
        if (field === "mint authority" && value.data.length === 82) {
          value.data[0] ^= 1;
          edited = true;
        }
        return value;
      });
      await assert.rejects(
        rehearseUsdcPayment(review),
        /local USDC rehearsal failed/,
      );
      assert.equal(edited, true);
      assert.equal(send.mock.callCount(), 1);
      assert.equal(fetch.mock.callCount(), 0);
    },
  );
}
