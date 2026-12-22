import assert from "node:assert/strict";
import test from "node:test";
import { openPostgresPaymentOrderStore as open } from "qavvi-agent-kit/solana/postgres-store";

// Driver errors must not leak diagnostics, silently retry, or return success
// for an acknowledgement the server cannot confirm. SQL and concurrency are
// exercised separately with a real primary in scripts/postgres-check.
function driver(fail) {
  const events = [];
  const diagnostic = new Error("internal driver detail");
  const pool = {
    async connect() {
      events.push("connect");
      if (fail === "connect") throw diagnostic;
      return {
        async query(text) {
          const verb = text.split(" ")[0];
          events.push(verb);
          if (fail === verb || (verb === "SELECT" && fail === "ROLLBACK"))
            throw diagnostic;
          return {
            rows: [],
            rowCount: 0,
            command: fail === "aborted" ? "ROLLBACK" : verb,
          };
        },
        release(error) {
          events.push(error ? "discard" : "release");
          if (fail === "release") throw diagnostic;
        },
      };
    },
  };
  return { store: open({ pool }), events };
}

test("no connection lease for malformed ledger requests", async () => {
  const { store, events } = driver();
  assert.throws(() => open({ pool: { query() {} } }));
  await assert.rejects(store.status(""));
  await assert.rejects(store.status("id", { id: "id" }));
  await assert.rejects(
    store.consume({ id: "id", challenge: "x", expiresAt: 3 }),
  );
  await assert.rejects(store.verifyAndClaim({ id: "bad" }));
  assert.deepEqual(events, []);
});

test("driver errors never expose diagnostics, retry or report a successful read", async () => {
  for (const failure of [
    "connect",
    "BEGIN",
    "SET",
    "SELECT",
    "COMMIT",
    "ROLLBACK",
    "release",
  ]) {
    const { store, events } = driver(failure);
    await assert.rejects(store.status("id"), (error) => {
      assert.equal(error.code, "QAVVI_LEDGER_UNAVAILABLE");
      assert.doesNotMatch(error.stack, /internal driver detail/);
      assert.equal(error.cause, undefined);
      return true;
    });
    assert.equal(events.filter((v) => v === "connect").length, 1);
    assert.equal(
      events.at(-1),
      failure === "ROLLBACK"
        ? "discard"
        : failure === "connect"
          ? "connect"
          : "release",
    );
  }
});

test("an aborted commit never counts as an empty ledger", async () => {
  const { store, events } = driver("aborted");
  await assert.rejects(store.status("id"), /commit unconfirmed/);
  assert.deepEqual(events.slice(-3), ["COMMIT", "ROLLBACK", "release"]);
  assert.equal(await driver().store.status("id"), undefined);
});
