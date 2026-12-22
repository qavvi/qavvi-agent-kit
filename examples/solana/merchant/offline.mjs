// HTTP contract tests only. No SDK, wallet, RPC, payment or hardware verification.
// Never wire these test doubles into your server.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { createMerchantHandler } from "./handler.mjs";

for (const asset of ["SOL", "USDC"]) {
  test(asset + " handler flow with an in-memory test double", async (t) => {
    t.mock.method(globalThis, "fetch", () => assert.fail("Unexpected network access"));
    const origin = "https://merchant.example";
    const id = "order_42";
    const session = {
      subject: "buyer",
      expiresAt: Date.now() + 60_000,
      csrf: randomBytes(32).toString("hex"),
    };
    const amount = asset === "SOL" ? { lamports: "1000000" } : { amount: "12500000" };
    const terms = {
      asset,
      sender: "test_payer",
      recipient: "test_merchant",
      maxFeeLamports: "5000",
      ...amount,
    };
    const challenge = randomBytes(32).toString("hex");
    const bytes = Buffer.alloc(asset === "SOL" ? 152 : 216, 7);
    const expiresAt = Date.now() + 30_000;
    const evidence = {
      signature: "2".repeat(87),
      review: {
        version: "qavvi-private-solana-review-v1",
        challenge,
        message: bytes.toString("base64"),
        opening: "1".repeat(64),
        capsule: {},
        policy: {},
      },
    };
    let row, storedTerms;
    const handle = createMerchantHandler({
      origin,
      sessionFor: () => session,
      orderFor: () => ({ id, subject: session.subject, ...terms }),
      store: {
        create({ id: key, ...args }) {
          assert.deepEqual(args, terms);
          storedTerms = structuredClone({ id: key, ...args });
          row = { id: key, asset, state: "open", signBy: expiresAt };
          return {
            id: key,
            asset,
            signBy: expiresAt,
            payment: {
              sender: args.sender,
              recipient: args.recipient,
              ...amount,
              message: bytes,
              challenge,
            },
          };
        },
        status(key, expected) {
          if (key !== row?.id) return undefined;
          assert.deepEqual(expected, storedTerms);
          return { ...row, termsMatched: true };
        },
        consume(input) {
          assert.deepEqual(input, { id: row.id, challenge, expiresAt });
          if (row.state !== "open") return false;
          row.state = "pending";
          return true;
        },
        reconcile(input) {
          assert.deepEqual(input, { id: row.id, ...evidence });
          return {
            order: row,
            settlement: { slot: 20, fee: 5000, signature: input.signature },
            authorizesCredit: false,
          };
        },
        verifyAndClaim(input) {
          assert.equal(row.state, "pending");
          assert.deepEqual(input, { id: row.id, ...evidence });
          Object.assign(row, {
            state: "paid",
            signature: input.signature,
            slot: 20,
            fee: 5000,
            creditedAt: Date.now(),
          });
        },
      },
    });
    async function post(route, data = {}, expected = 200) {
      const response = await handle(
        new Request(origin + "/payments/" + route, {
          method: "POST",
          headers: {
            origin,
            cookie: "fixture=offline",
            "X-CSRF-Token": session.csrf,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ id, ...data }),
        }),
      );
      assert.equal(response.status, expected);
      return response.json();
    }
    const created = await post("create", {}, 201);
    assert(Buffer.from(created.payment.message, "base64").equals(bytes));
    assert.equal(created.payment.challenge, challenge);
    assert.equal((await post("status")).state, "open");
    assert.equal((await post("consume", { challenge, expiresAt })).consumed, true);
    await post("consume", { challenge, expiresAt }, 409);
    await post("receipt", {}, 409);
    assert.equal((await post("reconcile", evidence)).authorizesCredit, false);
    assert.equal((await post("status")).state, "pending");
    const paid = await post("claim", evidence);
    assert.equal(paid.state, "paid");
    assert.equal(paid.signature, evidence.signature);
    assert.deepEqual(await post("receipt"), paid);
  });
}
