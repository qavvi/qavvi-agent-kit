// Internal IPC peer. There is no command-line path or connection option.
import assert from "node:assert/strict";
import { once } from "node:events";
import { registerHooks } from "node:module";
import { basename, join } from "node:path";
import { offline, selectFixture } from "./fixtures.mjs";

if (
  !process.connected ||
  process.argv.length !== 2 ||
  !/^qavvi-order-contention-[a-zA-Z0-9]{6}$/.test(basename(process.cwd()))
)
  process.exit(2);
const disconnected = () => process.exit(1);
process.on("disconnect", disconnected);

const sleep = new Int32Array(new SharedArrayBuffer(4));
async function command() {
  const [task] = await once(process, "message", { signal: AbortSignal.timeout(20000) });
  const wait = Number(task.start - process.hrtime.bigint()) / 1e6;
  if (wait > 0) Atomics.wait(sleep, 0, 0, wait);
  return task;
}

let active;
offline(async (signature) => {
  assert.equal(signature, active.proof.input.signature);
  if (active.op === "pending") return null;
  if (active.op === "claim") {
    // No child can finish a claim until all contenders have verified evidence
    // and reached the final RPC read for this order.
    process.send({ gate: true });
    assert.equal((await command()).op, "release");
  }
  return active.proof.record;
});

const entry = import.meta.resolve("qavvi-agent-kit/solana/order-store");
const subjects = ["payment-settlement.js", "usdc-settlement.js"].map(
  (f) => new URL(f, entry).href,
);
const hook = registerHooks({
  resolve(name, context, next) {
    if (name === "./payment-trust.js" && subjects.includes(context.parentURL))
      return { shortCircuit: true, url: new URL("./fixtures.mjs", import.meta.url).href };
    return next(name, context);
  },
});
const { openPaymentOrderStore } = await import("qavvi-agent-kit/solana/order-store");
hook.deregister();
const store = openPaymentOrderStore({ path: join(process.cwd(), "orders.sqlite") });

async function perform({ op, approval, id, proof }) {
  if (op === "reserve") return store.consume(approval) ? "won" : "refused";
  if (op === "status") return store.status(id)?.state;
  selectFixture(proof.pin);
  if (op === "audit") {
    const result = await store.reconcile(proof.input);
    assert.equal(result.authorizesCredit, false);
    assert.equal(result.order.state, "paid");
    assert.equal(result.settlement.signature, proof.input.signature);
    return "matched";
  }
  assert(["pending", "claim", "replay"].includes(op));
  const result = await store.verifyAndClaim(proof.input);
  assert.equal(result.signature, proof.input.signature);
  assert.equal(result.slot, proof.record.slot);
  assert.equal(result.fee, 5000);
  assert.equal(result.hardwareVerified, true);
  return "won";
}

process.send({ ready: true });
while (true) {
  active = await command();
  if (active.op === "close") break;
  const start = process.hrtime.bigint();
  let outcome;
  try {
    outcome = await perform(active);
  } catch (error) {
    if (error.code === "ERR_SQLITE_ERROR" && (error.errcode & 255) === 5) outcome = "busy";
    else if (error.code === "QAVVI_NOT_FINALIZED") outcome = "pending";
    else if (error.message === "No pending payment for this order.") outcome = "refused";
    else outcome = "unexpected";
  } finally {
    active = undefined;
    selectFixture(undefined);
  }
  process.send({ outcome, ms: Number(process.hrtime.bigint() - start) / 1e6 });
}
store.close();
process.off("disconnect", disconnected);
process.disconnect();
