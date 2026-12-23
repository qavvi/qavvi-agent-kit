// In-process Web Requests. Each client gets a distinct disposable session.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createMerchantHandler } from "../../examples/solana/merchant/handler.mjs";
import { fixture, selectFixture } from "../order-contention/fixtures.mjs";

const origin = "https://shop.example";
const id = "checkout";

function client(store, order) {
  const cookie = "session=" + randomBytes(32).toString("hex");
  const session = {
    subject: order.subject,
    csrf: randomBytes(32).toString("hex"),
    expiresAt: Date.now() + 60000,
  };
  const handle = createMerchantHandler({
    origin,
    store,
    sessionFor: (value) => (value === cookie ? session : null),
    orderFor: (input) => (input.id === order.id && input.subject === order.subject ? order : null),
  });
  return async (action, body = { id }, headers = {}) => {
    const response = await handle(
      new Request(origin + "/payments/" + action, {
        method: "POST",
        headers: {
          origin,
          cookie,
          "x-csrf-token": session.csrf,
          "content-type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      }),
    );
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    return response;
  };
}

async function read(response, status = 200) {
  assert.equal(response.status, status);
  return response.json();
}

export async function merchantChecks({ stores, simulate, interceptWrite, reopen, onRecovered }) {
  const recovered = [];
  // These customers intentionally have the same public order number.
  for (const [i, asset] of ["SOL", "USDC"].entries()) {
    simulate();
    let order;
    const { approval, proof } = await fixture(
      {
        async create(input) {
          order = { ...input, subject: "customer-" + i, id };
          const post = client(stores[0], order);
          const created = await read(await post("create"), 201);
          assert.equal(created.id, id);
          assert.equal(created.asset, asset);
          created.payment.message = Uint8Array.from(Buffer.from(created.payment.message, "base64"));
          return created;
        },
      },
      20 + i,
      true,
    );
    selectFixture(proof.pin);
    const claim = { ...proof.input, id };
    const reservation = { ...approval, id };
    const clients = stores.map((store) => client(store, order));
    const [post] = clients;
    let finalized = false;
    let reads = 0;
    simulate((signature) => {
      assert.equal(signature, claim.signature);
      reads++;
      return finalized ? proof.record : null;
    });

    for (const headers of [{ cookie: "invalid" }, { "x-csrf-token": "invalid" }])
      assert.deepEqual(await read(await post("consume", reservation, headers), 403), {
        error: "forbidden",
      });
    assert.equal((await read(await post("status"))).state, "open");
    const attempts = await Promise.all(clients.map((send) => send("consume", reservation)));
    assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409, 409]);
    for (const response of attempts)
      assert.deepEqual(
        await response.json(),
        response.ok ? { consumed: true } : { error: "signing_stopped" },
      );
    assert.deepEqual(await read(await post("claim", claim), 202), { error: "not_finalized" });
    assert.equal((await read(await post("status"))).state, "pending");
    assert.deepEqual(await read(await post("receipt"), 409), { error: "uncredited" });
    assert.equal(reads, 1);

    finalized = true;
    if (asset === "SOL") {
      const response = await post("claim", claim);
      assert.equal(response.status, 200);
      await response.body.cancel(); // Drop the HTTP reply before the customer sees the receipt.
    } else {
      let commits = 0;
      const lost = interceptWrite(() => {
        commits++;
        throw Error("Fixture lost the database acknowledgement");
      });
      assert.deepEqual(await read(await client(lost, order)("claim", claim), 409), {
        error: "check_status",
      });
      assert.equal(commits, 1);
    }
    assert.equal(reads, 2);

    // Close all old pools. A new application instance needs only the
    // authenticated subject and order number to recover the paid receipt.
    stores = await reopen();
    const fresh = client(stores[0], order);
    const status = await read(await fresh("status"));
    assert.equal(status.state, "paid");
    assert.equal(status.asset, asset);
    const receipt = await read(await fresh("receipt"));
    assert(Number.isSafeInteger(receipt.creditedAt) && receipt.creditedAt > 0);
    assert.deepEqual(receipt, {
      id,
      state: "paid",
      asset,
      signature: claim.signature,
      slot: proof.record.slot,
      fee: proof.record.meta.fee,
      creditedAt: receipt.creditedAt,
      transactionUrl: "https://explorer.solana.com/tx/" + claim.signature,
    });
    const changed = client(stores[1], { ...order, maxFeeLamports: "4999" });
    assert.deepEqual(await read(await changed("receipt"), 409), { error: "check_status" });
    assert.deepEqual(await read(await fresh("consume", reservation), 409), {
      error: "signing_stopped",
    });
    assert.deepEqual(await read(await fresh("claim", claim), 409), { error: "check_status" });
    assert.equal(reads, 2);
    assert.deepEqual(await read(await fresh("reconcile", claim)), {
      id,
      asset,
      state: "paid",
      slot: receipt.slot,
      fee: receipt.fee,
      matched: true,
      authorizesCredit: false,
    });
    assert.equal(reads, 3);
    assert.deepEqual(await read(await client(stores[2], order)("receipt")), receipt);
    onRecovered(order);
    recovered.push(asset);
  }
  return { routes: 6, recovered };
}
