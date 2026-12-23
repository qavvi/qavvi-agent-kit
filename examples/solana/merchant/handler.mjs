// Mount this handler on an existing HTTPS application. It never listens,
// requests a wallet signature, sends a transaction or logs a request.
import { createHash, timingSafeEqual } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

const actions = new Map([
  ["/payments/create", ["id"]],
  ["/payments/status", ["id"]],
  ["/payments/recovery", ["id"]],
  ["/payments/consume", ["id", "challenge", "expiresAt"]],
  ["/payments/claim", ["id", "signature", "review"]],
  ["/payments/reconcile", ["id", "signature", "review"]],
  ["/payments/receipt", ["id"]],
]);
const hex = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const signatureText = (value) =>
  typeof value === "string" && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(value);
const positive = (value) => Number.isSafeInteger(value) && value > 0;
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
    (!signatureText(input.signature) ||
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

function terms(id, order) {
  const { asset, sender, recipient, maxFeeLamports, slotWindow } = order;
  return {
    id,
    asset,
    sender,
    recipient,
    maxFeeLamports,
    ...(asset === "SOL" ? { lamports: order.lamports } : { amount: order.amount }),
    ...(slotWindow !== undefined && { slotWindow: structuredClone(slotWindow) }),
  };
}

function receipt(id, row) {
  if (row.state !== "paid") return reject(409, "uncredited");
  const { asset, signature, slot, fee, creditedAt } = row;
  if (!signatureText(signature) || !positive(slot) || !positive(fee) || !positive(creditedAt))
    return reject(409, "check_status");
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
    const csrf = h.get("x-csrf-token");
    if (!cookie) return reject(403, "forbidden");
    let session, input, order;
    try {
      session = await sessionFor(cookie);
      if (!authorized(session, csrf)) return reject(403, "forbidden");
    } catch {
      return reject(403, "forbidden");
    }
    const { subject, expiresAt: sessionDeadline } = session;
    const active = (current) =>
      Date.now() < sessionDeadline && authorized(current, csrf) && current.subject === subject;
    try {
      input = await parse(request, keys);
    } catch {
      return reject(400, "invalid_request");
    }
    const { id } = input;
    if (!active(session)) return reject(403, "forbidden");
    try {
      order = await orderFor({ id, subject });
    } catch {
      return reject(503, "unavailable");
    }
    if (!order || order.id !== id || order.subject !== subject) return reject(404, "not_found");
    if (!active(session)) return reject(403, "forbidden");

    // Customers with the same local order number still use distinct ledger IDs.
    const ledgerId = createHash("sha256")
      .update(JSON.stringify([subject, id]))
      .digest("hex");
    try {
      const expected = terms(ledgerId, order);
      const { asset, maxFeeLamports } = expected;
      // A database or RPC read can outlive a session or an order revision.
      // Discard stale responses. Never retry a possibly committed operation.
      async function recheck() {
        if (!active(session)) return reject(403, "forbidden");
        let current, latest;
        try {
          current = await sessionFor(cookie);
          if (!active(current)) return reject(403, "forbidden");
        } catch {
          return reject(403, "forbidden");
        }
        try {
          latest = await orderFor({ id, subject });
        } catch {
          return reject(503, "unavailable");
        }
        if (!active(current) || !active(session)) return reject(403, "forbidden");
        if (!latest || latest.id !== id || latest.subject !== subject)
          return reject(404, "not_found");
        if (!isDeepStrictEqual(expected, terms(ledgerId, latest)))
          return reject(409, "check_status");
      }

      async function checkedStatus() {
        const row = url.pathname === "/payments/recovery"
          ? await store.status(ledgerId, expected, "recovery")
          : await store.status(ledgerId, expected);
        // Older SDK builds silently ignore the second argument.
        if (
          row !== undefined &&
          (row?.termsMatched !== true || row.id !== ledgerId || row.asset !== asset)
        )
          throw Error();
        return row;
      }

      if (url.pathname === "/payments/create") {
        const created = await store.create(expected);
        const failure = await recheck();
        if (failure) return failure;
        const { payment, signBy, settleBy, firstSlot, lastSlot } = created;
        if (
          created.id !== ledgerId ||
          created.asset !== asset ||
          !positive(signBy) ||
          signBy <= Date.now()
        )
          return reject(409, "check_status");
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
      const row = await checkedStatus();
      const failure = await recheck();
      if (failure) return failure;
      if (!row) return reject(404, "not_found");
      if (url.pathname === "/payments/consume") {
        const { challenge, expiresAt } = input;
        const consumed = await store.consume({ id: ledgerId, challenge, expiresAt });
        const failure = await recheck();
        if (failure) return failure;
        return consumed === true &&
          positive(row.signBy) &&
          Date.now() < Math.min(expiresAt, row.signBy)
          ? respond(200, { consumed: true })
          : reject(409, "signing_stopped");
      }
      if (url.pathname === "/payments/reconcile" || url.pathname === "/payments/claim") {
        const claim = url.pathname === "/payments/claim";
        const evidence = { id: ledgerId, review: input.review, signature: input.signature };
        let result;
        try {
          result = claim ? await store.verifyAndClaim(evidence) : await store.reconcile(evidence);
        } catch (error) {
          // The provider checks can outlive the session. Only expose fixed
          // outcomes from this operation while the original order still matches.
          const failure = await recheck();
          if (failure) return failure;
          switch (error?.code) {
            case "QAVVI_NOT_FINALIZED":
              return reject(202, "not_finalized");
            case "QAVVI_SETTLEMENT_UNAVAILABLE":
              return reject(503, "settlement_unavailable");
            case "QAVVI_SETTLEMENT_DISAGREEMENT":
              return reject(409, "settlement_disagreement");
            default:
              return reject(409, "check_status");
          }
        }
        if (claim) {
          const latest = await checkedStatus();
          const failure = await recheck();
          if (failure) return failure;
          if (latest?.signature !== input.signature) return reject(409, "check_status");
          return receipt(id, latest);
        }
        const { order: latest, settlement, authorizesCredit } = result;
        const failure = await recheck();
        if (failure) return failure;
        if (
          authorizesCredit !== false ||
          latest.id !== ledgerId ||
          latest.asset !== asset ||
          settlement.signature !== input.signature ||
          (latest.state === "paid" && latest.signature !== input.signature) ||
          !positive(settlement.fee) ||
          !positive(settlement.slot)
        )
          return reject(409, "check_status");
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
      if (url.pathname === "/payments/status" || url.pathname === "/payments/recovery") {
        const { asset, state, signBy, settleBy, firstSlot, lastSlot } = row;
        const status = { id, asset, state, signBy, settleBy, firstSlot, lastSlot };
        if (url.pathname === "/payments/status") return respond(200, status);
        if (!["pending", "reconcile"].includes(state) || !hex(row.recoveryDigest))
          return reject(409, "check_status");
        return respond(200, { ...status, recoveryDigest: row.recoveryDigest });
      }
      return receipt(id, row);
    } catch {
      if (!active(session)) return reject(403, "forbidden");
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
