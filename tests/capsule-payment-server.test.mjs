import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createTransferMessage } from "qavvi-agent-kit/solana";
import { reviewMainnetPayment } from "qavvi-agent-kit/solana/payment";
import { reviewProjectPayment } from "qavvi-agent-kit/solana/payment/server";

const key = "qv_project_" + "b".repeat(64);
const terms = {
  sender: "8VkYENhMpecLZhdqyz94rSraFByaLMKP1ojhnRmGKDo9",
  recipient: "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh",
  lamports: "1000000",
};
const options = {
  ...terms,
  message: createTransferMessage({
    ...terms,
    format: "v0",
    recentBlockhash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  }),
  challenge: "a".repeat(64),
};

test("project keys cannot bypass payment checks or fall back to anonymous traffic", async (t) => {
  const send = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ error: key }, { status: 401 }),
  );
  for (const invalid of [
    undefined,
    "",
    key + "\n",
    "x" + key,
    key.toUpperCase(),
  ])
    await assert.rejects(reviewProjectPayment(options, invalid), /project key/);
  await assert.rejects(
    reviewProjectPayment({ ...options, lamports: "5" }, key),
  );
  assert.equal(send.mock.callCount(), 0);

  await assert.rejects(reviewProjectPayment(options, key), {
    message: "Capsule worker request failed.",
  });
  assert.equal(send.mock.callCount(), 1);
  const [url, init] = send.mock.calls[0].arguments;
  assert.equal(url, "https://qavvi.xyz/api/solana/v1/tdx/attest");
  assert.equal(init.headers["X-Qavvi-Key"], key);
  assert.deepEqual(Object.keys(JSON.parse(init.body)), ["nonce"]);
  await assert.rejects(reviewMainnetPayment(options), /worker request failed/);
  assert.equal(send.mock.callCount(), 2);
  assert.equal(
    send.mock.calls[1].arguments[1].headers["X-Qavvi-Key"],
    undefined,
  );
});

test("only the two pinned POST requests can carry a project key", async (t) => {
  // Substitute the internal consumer to inspect routing without a live key.
  const subject = new URL(
    "../src/capsules/payment-server.js?test",
    import.meta.url,
  );
  const mock =
    "data:text/javascript," +
    encodeURIComponent(
      "export function reviewPayment({url, init}, send) { return send(url, init); }",
    );
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (id === "./payment-guard.js" && context.parentURL === subject.href)
        return { shortCircuit: true, url: mock };
      return next(id, context);
    },
  });
  const { reviewProjectPayment: run } = await import(subject);
  hooks.deregister();
  const send = t.mock.method(globalThis, "fetch", () => Response.json({}));
  const base = "https://qavvi.xyz/api/solana/v1/tdx/";
  const init = { method: "POST", redirect: "error", credentials: "omit" };
  for (const url of [
    base + "collateral",
    base + "review?x=1",
    "https://example.com/attest",
  ])
    await assert.rejects(run({ url, init }, key), /Invalid/);
  for (const change of [
    { method: "GET" },
    { redirect: "follow" },
    { credentials: "include" },
  ])
    await assert.rejects(
      run({ url: base + "review", init: { ...init, ...change } }, key),
      /Invalid/,
    );
  assert.equal(send.mock.callCount(), 0);
  for (const route of ["attest", "review"]) {
    await run({ url: base + route, init }, key);
    assert.equal(
      send.mock.calls.at(-1).arguments[1].headers["X-Qavvi-Key"],
      key,
    );
  }
  assert.equal(init.headers, undefined);
});

test("only the Qavvi Wallet origin changes the public collateral route", async (t) => {
  const subject = new URL(
    "../src/capsules/payment-trust.js?test",
    import.meta.url,
  );
  const mock =
    "data:text/javascript," +
    encodeURIComponent(
      "export function createTdxVerifier({loadCollateral}) { return loadCollateral; }",
    );
  const hooks = registerHooks({
    resolve(id, context, next) {
      if (id === "./tdx-verify.js" && context.parentURL === subject.href)
        return { shortCircuit: true, url: mock };
      return next(id, context);
    },
  });
  const { paymentTrust } = await import(subject);
  hooks.deregister();
  const send = t.mock.method(globalThis, "fetch", async () =>
    Response.json({}),
  );
  const location = Object.getOwnPropertyDescriptor(globalThis, "location");
  t.after(() => {
    if (location) Object.defineProperty(globalThis, "location", location);
    else delete globalThis.location;
  });
  const wallet = "https://wallet.qavvi.xyz";
  for (const origin of [wallet, wallet + ".example", "https://example.com"]) {
    Object.defineProperty(globalThis, "location", {
      value: { origin },
      configurable: true,
    });
    await paymentTrust().verifyHardware();
    const [url, init] = send.mock.calls.at(-1).arguments;
    assert.equal(
      url,
      (origin === wallet ? wallet : "https://qavvi.xyz") +
        "/api/solana/v1/tdx/collateral",
    );
    assert.equal(init.headers, undefined);
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
  }
});
