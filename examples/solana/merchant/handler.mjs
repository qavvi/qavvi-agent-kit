// Mount this handler on an existing HTTPS application. It never listens,
// requests a wallet signature, sends a transaction or logs a request.
import { createHash, timingSafeEqual } from "node:crypto";

const actions = new Map([
  ["/payments/create", ["id"]],
  ["/payments/status", ["id"]],
  ["/payments/consume", ["id", "challenge", "expiresAt"]],
  ["/payments/claim", ["id", "signature", "review"]],
  ["/payments/reconcile", ["id", "signature", "review"]],
  ["/payments/receipt", ["id"]],
]);
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const object = (value) => value && Object.getPrototypeOf(value) === Object.prototype;
const shape = (value, keys) =>
  object(value) &&
  Object.keys(value).length === keys.length &&
  keys.every((key) => Object.hasOwn(value, key));
const headers = {
  "Cache-Control": "private, no-store",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
};
const respond = (status, value) => Response.json(value, { status, headers });
const reject = (status, error) => respond(status, { error });

// Bound the actual stream even if Content-Length is absent or incorrect.
async function parse(request, keys) {
  const limit = keys.includes("review") ? 128 * 1024 : 1024;
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^[1-9]\d{0,5}$/.test(declared) || Number(declared) > limit))
    throw Error();
  const bytes = Buffer.alloc(limit);
  let length = 0;
  for await (const chunk of request.body) {
    if (length + chunk.length > limit) throw Error();
    bytes.set(chunk, length);
    length += chunk.length;
  }
  if (declared !== null && Number(declared) !== length) throw Error();
  const input = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length)),
  );
  if (
    !shape(input, keys) ||
    typeof input.id !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(input.id)
  )
    throw Error();
  if (
    keys.includes("challenge") &&
    (!hex(input.challenge) || !Number.isSafeInteger(input.expiresAt))
  )
    throw Error();
  if (
    keys.includes("review") &&
    (typeof input.signature !== "string" ||
      !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(input.signature) ||
      !shape(input.review, [
        "version",
        "message",
        "opening",
        "challenge",
        "capsule",
        "policy",
      ]) ||
      input.review.version !== "qavvi-private-solana-review-v1" ||
      !hex(input.review.challenge) ||
      !hex(input.review.opening) ||
      !object(input.review.capsule) ||
      !object(input.review.policy) ||
      typeof input.review.message !== "string" ||
      ![204, 288].includes(input.review.message.length))
  )
    throw Error();
  return input;
}

function authorized(session, csrf) {
  return (
    typeof session?.subject === "string" &&
    session.subject.length > 0 &&
    session.subject.length <= 256 &&
    Number.isSafeInteger(session.expiresAt) &&
    Date.now() < session.expiresAt &&
    hex(session.csrf) &&
    hex(csrf) &&
    timingSafeEqual(Buffer.from(session.csrf), Buffer.from(csrf))
  );
}

function receipt(id, row) {
  if (row.state !== "paid") return reject(409, "uncredited");
  const { asset, signature, slot, fee, creditedAt } = row;
  return respond(200, {
    id,
    state: "paid",
    asset,
    signature,
    slot,
    fee,
    creditedAt,
    transactionUrl: "https://explorer.solana.com/tx/" + signature,
  });
}

// sessionFor validates the server session cookie. orderFor loads the server's
// immutable order for that authenticated customer. No body fields select terms.
export function createMerchantHandler({ origin, sessionFor, orderFor, store }) {
  if (
    typeof origin !== "string" ||
    new URL(origin).origin !== origin ||
    !origin.startsWith("https://") ||
    typeof sessionFor !== "function" ||
    typeof orderFor !== "function" ||
    ["create", "consume", "verifyAndClaim", "status", "reconcile"].some(
      (key) => typeof store?.[key] !== "function",
    )
  )
    throw Error("Configure the HTTPS origin, session, order lookup and payment store.");

  return async function handle(request) {
    const { headers: h } = request;
    const url = new URL(request.url);
    const keys = actions.get(url.pathname);
    if (!keys || url.href !== origin + url.pathname) return reject(404, "not_found");
    if (request.method !== "POST") return reject(405, "post_required");
    if (
      h.get("origin") !== origin ||
      (h.has("host") && h.get("host") !== url.host) ||
      (h.has("sec-fetch-site") && h.get("sec-fetch-site") !== "same-origin")
    )
      return reject(403, "forbidden");
    if (
      !/^application\/json(?:;\s*charset=utf-8)?$/i.test(h.get("content-type") ?? "") ||
      h.has("content-encoding")
    )
      return reject(415, "json_required");

    const cookie = h.get("cookie");
    if (!cookie) return reject(403, "forbidden");
    let session, input, order;
    try {
      session = await sessionFor(cookie);
      if (!authorized(session, h.get("x-csrf-token"))) return reject(403, "forbidden");
    } catch {
      return reject(403, "forbidden");
    }
    const subject = session.subject;
    try {
      input = await parse(request, keys);
    } catch {
      return reject(400, "invalid_request");
    }
    const { id } = input;
    try {
      order = await orderFor({ id, subject });
    } catch {
      return reject(503, "unavailable");
    }
    if (!order || order.id !== id || order.subject !== subject) return reject(404, "not_found");
    if (!authorized(session, h.get("x-csrf-token")) || session.subject !== subject)
      return reject(403, "forbidden");

    // Customers with the same local order number still use distinct ledger IDs.
    const ledgerId = createHash("sha256")
      .update(JSON.stringify([subject, id]))
      .digest("hex");
    try {
      if (url.pathname === "/payments/create") {
        const { asset, sender, recipient, maxFeeLamports, slotWindow } = order;
        const created = await store.create({
          id: ledgerId,
          asset,
          sender,
          recipient,
          maxFeeLamports,
          ...(asset === "SOL" ? { lamports: order.lamports } : { amount: order.amount }),
          ...(slotWindow !== undefined && { slotWindow }),
        });
        const { payment, signBy, settleBy, firstSlot, lastSlot } = created;
        return respond(201, {
          id,
          asset,
          maxFeeLamports,
          signBy,
          settleBy,
          firstSlot,
          lastSlot,
          payment: {
            sender: payment.sender,
            recipient: payment.recipient,
            challenge: payment.challenge,
            ...(asset === "SOL" ? { lamports: payment.lamports } : { amount: payment.amount }),
            message: Buffer.from(payment.message).toString("base64"),
          },
        });
      }
      if (url.pathname === "/payments/consume") {
        const { challenge, expiresAt } = input;
        return (await store.consume({ id: ledgerId, challenge, expiresAt })) === true
          ? respond(200, { consumed: true })
          : reject(409, "signing_stopped");
      }
      if (url.pathname === "/payments/reconcile") {
        const { order: latest, settlement } = await store.reconcile({
          id: ledgerId,
          review: input.review,
          signature: input.signature,
        });
        return respond(200, {
          id,
          asset: latest.asset,
          state: latest.state,
          slot: settlement.slot,
          fee: settlement.fee,
          matched: true,
          authorizesCredit: false,
        });
      }
      if (url.pathname === "/payments/claim") {
        await store.verifyAndClaim({
          id: ledgerId,
          review: input.review,
          signature: input.signature,
        });
      }
      const row = await store.status(ledgerId);
      if (!row) return reject(404, "not_found");
      if (url.pathname === "/payments/status") {
        const { asset, state, signBy, settleBy, firstSlot, lastSlot } = row;
        return respond(200, { id, asset, state, signBy, settleBy, firstSlot, lastSlot });
      }
      return receipt(id, row);
    } catch (error) {
      if (error?.code === "QAVVI_NOT_FINALIZED") return reject(202, "not_finalized");
      return reject(409, "check_status");
    }
  };
}

// Real SDK entry point. Provision once, separately, then open on startup.
export async function openMerchant({ path, origin, sessionFor, orderFor }) {
  const { openPaymentOrderStore } = await import("@qavvi/capsules/order-store");
  const store = openPaymentOrderStore({ path });
  try {
    const handle = createMerchantHandler({ origin, sessionFor, orderFor, store });
    return { handle, close: store.close };
  } catch (error) {
    store.close();
    throw error;
  }
}
