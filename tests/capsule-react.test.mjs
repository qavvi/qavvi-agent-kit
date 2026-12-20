import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement, StrictMode } from "react";
import { act, create } from "react-test-renderer";
import { usePaymentReview as realHook } from "qavvi-agent-kit/solana/react";

// Exercise actual React lifecycle, with controlled completion order. The
// regular payment tests separately exercise validation, encryption and wallet
// approval. The public hook exposes no mock or transport parameter.
const subject = new URL("../src/capsules/react.js?test", import.meta.url);
const mock =
  "data:text/javascript," +
  encodeURIComponent(`
  export function reviewMainnetPayment(input) {
    return input.result;
  }
`);
const hooks = registerHooks({
  resolve(id, context, next) {
    if (id === "./payment-guard.js" && context.parentURL === subject.href)
      return { shortCircuit: true, url: mock };
    return next(id, context);
  },
});
const { usePaymentReview } = await import(subject);
hooks.deregister();

function mount(t, useReview = usePaymentReview) {
  let output, renderer;
  function Probe() {
    output = useReview();
    return null;
  }
  act(() => {
    renderer = create(createElement(StrictMode, null, createElement(Probe)));
  });
  const unmount = () => act(() => renderer.unmount());
  t.after(unmount);
  return {
    get state() {
      return output;
    },
    unmount,
  };
}

const guard = (sign = assert.fail, expiresAt = Date.now() + 60_000) =>
  Object.freeze({ sign, expiresAt, review: { secret: "private contents" } });

test("a review needs a user call and local validation failure reveals no input", async (t) => {
  const send = t.mock.method(globalThis, "fetch", assert.fail);
  const view = mount(t, realHook);
  assert.equal(view.state.status, "idle");
  await act(() => view.state.review({ bogus: "private contents" }));
  assert.equal(view.state.status, "error");
  assert.equal(view.state.guard, undefined);
  assert.equal(JSON.stringify(view.state), '{"status":"error"}');
  assert.equal(send.mock.callCount(), 0);
});

test("replacement and clearing ignore delayed results", async (t) => {
  const view = mount(t);
  const first = Promise.withResolvers();
  let pending;
  act(() => {
    pending = view.state.review({ result: first.promise });
  });
  assert.equal(view.state.status, "reviewing");
  const second = guard();
  await act(() => view.state.review({ result: second }));
  first.reject(new Error("Old request failed."));
  await act(() => pending);
  assert.equal(view.state.status, "ready");
  assert.equal(view.state.guard.review, second.review);
  const stale = view.state.guard;
  const third = Promise.withResolvers();
  act(() => {
    pending = view.state.review({ result: third.promise });
  });
  await assert.rejects(stale.sign({}), /fresh payment/);
  act(() => view.state.reset());
  third.resolve(guard());
  await act(() => pending);
  assert.equal(view.state.status, "idle");
  assert.equal(view.state.guard, undefined);
});

test("captured handles become unusable after reset, expiry or unmount", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const view = mount(t);
  await act(() => view.state.review({ result: guard() }));
  const cleared = view.state.guard;
  act(() => view.state.reset());
  await assert.rejects(cleared.sign({}), /fresh payment/);

  await act(() => view.state.review({ result: guard() }));
  const expired = view.state.guard;
  act(() => t.mock.timers.tick(60_001));
  assert.equal(view.state.status, "expired");
  assert.equal(view.state.guard, undefined);
  await assert.rejects(expired.sign({}), /fresh payment/);

  await act(() => view.state.review({ result: guard() }));
  const retired = view.state.guard;
  view.unmount();
  await assert.rejects(retired.sign({}), /fresh payment/);
});

test("a signature attempt consumes the guard even on wallet rejection", async (t) => {
  const view = mount(t);
  const sign = t.mock.fn(async () => {
    throw Error("Declined.");
  });
  await act(() => view.state.review({ result: guard(sign) }));
  assert.equal(sign.mock.callCount(), 0);
  const { sign: request } = view.state.guard;
  const options = {};
  await act(async () => {
    await assert.rejects(request(options), /Declined/);
    await assert.rejects(request(options), /fresh payment/);
  });
  assert.equal(sign.mock.callCount(), 1);
  assert.equal(sign.mock.calls[0].arguments[0], options);
  assert.equal(view.state.status, "used");
  assert.equal(view.state.guard, undefined);
});
