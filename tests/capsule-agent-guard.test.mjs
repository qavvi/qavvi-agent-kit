import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createHostedWorker } from "qavvi-agent-kit/solana/hosted";
import { runAgentGuard } from "../examples/solana/agent-guard.mjs";

test("agent guard checks one encrypted review, rejects a one-lamport edit before consent and blocks replay", async (t) => {
  const network = t.mock.method(globalThis, "fetch", () =>
    assert.fail("Unexpected network access"),
  );
  const keys = new Map();
  const seed = randomBytes(32);
  const worker = await createHostedWorker({
    seed,
    store: {
      async put(id, bytes, expiresAt) {
        assert.ok(!keys.has(id));
        keys.set(id, { bytes: Uint8Array.from(bytes), expiresAt });
      },
      async take(id) {
        const slot = keys.get(id);
        keys.delete(id);
        return slot?.expiresAt > Date.now() ? slot.bytes : null;
      },
    },
  });
  seed.fill(0);
  t.after(() => worker.close());

  const calls = [];
  async function fetch(url, { body }) {
    const path = new URL(url).pathname;
    calls.push(path);
    if (path === "/api/solana/v1/manifest")
      return Response.json(await worker.manifest());
    assert.equal(path, "/api/solana/v1/review");
    assert.doesNotMatch(body, /"(maxLamports|recipient|lamports)"/);
    return Response.json(await worker.review(JSON.parse(body)));
  }
  assert.equal(
    await runAgentGuard({ workerPin: worker.fingerprint, fetch }),
    "500",
  );
  assert.deepEqual(calls, ["/api/solana/v1/manifest", "/api/solana/v1/review"]);
  assert.equal(keys.size, 0);
  await assert.rejects(
    runAgentGuard({ workerPin: "0".repeat(64), fetch }),
    /trusted fingerprint/,
  );
  assert.deepEqual(calls.slice(2), ["/api/solana/v1/manifest"]);
  for (const slot of keys.values()) slot.bytes.fill(0);
  assert.equal(network.mock.callCount(), 0);
});
