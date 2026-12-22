// Exercise a copy of the example in a clean npm consumer. Chromium never
// leaves the interception boundary. Only the ledger and session are fixtures.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createMerchantHandler } from "../../examples/solana/merchant/handler.mjs";

export async function checkCheckout({ t, browser, bundle, installed }) {
  const origin = "https://shop.example";
  const csrf = randomBytes(32).toString("hex");
  const bs58 = installed("bs58").default;
  const signature = bs58.encode(randomBytes(64));
  const order = {
    id: "checkout_27",
    asset: "USDC",
    sender: "8VkYENhMpecLZhdqyz94rSraFByaLMKP1ojhnRmGKDo9",
    recipient: "8TT2EwWMSs4s4jtVzwki1c4HCDvF4shACDEL6VcRagPh",
    amount: "12500000",
    maxFeeLamports: "5000",
  };
  let active = true;
  let mode = "normal";
  const calls = [];
  const unexpected = [];
  const session = { csrf, subject: "account", expiresAt: Date.now() + 60_000 };
  const unused = () => {
    unexpected.push("write");
    throw Error();
  };
  const handle = createMerchantHandler({
    origin,
    sessionFor: (cookie) =>
      active && cookie === "session=fixture" ? session : null,
    orderFor: ({ id, subject }) =>
      id === order.id ? { ...order, subject } : null,
    store: {
      create: unused,
      consume: unused,
      verifyAndClaim: unused,
      reconcile: unused,
      async status(id, expected) {
        assert.deepEqual(expected, { ...order, id });
        const now = Date.now();
        return {
          id,
          asset: order.asset,
          termsMatched: true,
          state: "paid",
          firstSlot: 800,
          lastSlot: 1099,
          signBy: now + 30_000,
          settleBy: now + 270_000,
          slot: 805,
          fee: 5000,
          creditedAt: now,
          signature,
        };
      },
    },
  });
  const example = await readFile(
    new URL("../../examples/solana/merchant/client.mjs", import.meta.url),
    "utf8",
  );
  const result = await bundle(
    example.replaceAll("qavvi-agent-kit/solana/", "@qavvi/capsules/"),
  );
  const page = await browser.newPage({ serviceWorkers: "block" });
  t.after(() => {
    if (!page.isClosed()) return page.close();
  });
  await page
    .context()
    .addCookies([
      {
        name: "session",
        value: "fixture",
        httpOnly: true,
        secure: true,
        sameSite: "Strict",
        url: origin,
      },
    ]);
  await page.route("**/*", async (route) => {
    const r = route.request();
    const url = new URL(r.url());
    if (url.href === origin + "/" && r.method() === "GET")
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Offline merchant test</title>",
      });
    if (
      url.origin !== origin ||
      !["/payments/status", "/payments/receipt"].includes(url.pathname) ||
      r.method() !== "POST"
    ) {
      unexpected.push("network");
      return route.abort();
    }
    calls.push(url.pathname);
    if (mode === "redirect")
      return route.fulfill({
        status: 307,
        headers: { location: "https://different.example/payments/status" },
      });
    const response = await handle(
      new Request(r.url(), {
        method: r.method(),
        headers: await r.allHeaders(),
        body: r.postDataBuffer(),
      }),
    );
    const payload = await response.json();
    if (mode === "link")
      payload.transactionUrl = "https://different.example/receipt";
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: JSON.stringify(payload),
    });
  });
  await page.goto(origin);
  await page.addScriptTag({ content: result.outputFiles[0].text });
  await page.evaluate(
    ({ expected, csrf }) => {
      globalThis.current = true;
      globalThis.checkout = capsules.createMerchantClient({
        expected,
        csrf,
        isCurrent: () => globalThis.current,
      });
    },
    { expected: order, csrf },
  );
  await t.test(
    "same-origin session can recover the correct paid receipt",
    async () => {
      const row = await page.evaluate(() => checkout.status());
      assert.equal(row.state, "paid");
      const receipt = await page.evaluate(
        (s) => checkout.receipt(s),
        signature,
      );
      assert.equal(receipt.signature, signature);
      assert.equal(
        receipt.transactionUrl,
        "https://explorer.solana.com/tx/" + signature,
      );
      assert.deepEqual(calls, ["/payments/status", "/payments/receipt"]);
    },
  );
  await t.test(
    "a mismatched signature or substituted Explorer link is rejected",
    async () => {
      await assert.rejects(
        page.evaluate((s) => checkout.receipt(s), bs58.encode(randomBytes(64))),
      );
      mode = "link";
      await assert.rejects(
        page.evaluate((s) => checkout.receipt(s), signature),
      );
      mode = "normal";
    },
  );
  await t.test(
    "no session reuse after logout or cross-origin redirect",
    async () => {
      mode = "redirect";
      await assert.rejects(page.evaluate(() => checkout.status()));
      mode = "normal";
      active = false;
      await assert.rejects(page.evaluate(() => checkout.status()));
      active = true;
      const count = calls.length;
      await page.evaluate(() => {
        globalThis.current = false;
      });
      await assert.rejects(page.evaluate(() => checkout.status()));
      assert.equal(calls.length, count);
      assert.deepEqual(unexpected, []);
    },
  );
}
