// Browser-only example. Installed SDK users import @qavvi/capsules/payment
// and @qavvi/capsules/usdc in place of the two repository imports below.
import { reviewMainnetPayment, unlockPaymentRecovery } from "qavvi-agent-kit/solana/payment";
import { reviewMainnetUsdcPayment, unlockUsdcPaymentRecovery } from "qavvi-agent-kit/solana/usdc";
import bs58 from "bs58";

const feature = "solana:signTransaction";
const unknown = Symbol();
// Only these private objects can carry an outcome across the error boundary.
// Matching a code on a thrown wallet or network error is insufficient.
const settlementErrors = [
  {
    status: 202,
    error: "not_finalized",
    code: "QAVVI_NOT_FINALIZED",
    message: "Payment finalization is unknown.",
  },
  {
    status: 503,
    error: "settlement_unavailable",
    code: "QAVVI_SETTLEMENT_UNAVAILABLE",
    message: "The second provider could not confirm the payment. Check the order status.",
  },
  {
    status: 409,
    error: "settlement_disagreement",
    code: "QAVVI_SETTLEMENT_DISAGREEMENT",
    message: "Payment records disagree. Ask the merchant to review the original payment.",
  },
];
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const hex = (v) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const raw = (v) =>
  typeof v === "string" && /^[1-9][0-9]{0,19}$/.test(v) && BigInt(v) <= 0xffffffffffffffffn;
function check(ok) {
  if (!ok) throw unknown;
}

async function sha256(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fields(obj, names) {
  check(
    obj &&
      Object.getPrototypeOf(obj) === Object.prototype &&
      Reflect.ownKeys(obj).length === names.length,
  );
  for (const name of names) {
    const field = Object.getOwnPropertyDescriptor(obj, name);
    check(field?.enumerable && Object.hasOwn(field, "value"));
  }
  return obj;
}

function base58(value, length) {
  check(
    typeof value === "string" &&
      value.length >= length &&
      value.length <= (length === 32 ? 44 : 88),
  );
  const bytes = bs58.decode(value);
  check(bytes.length === length && bytes.some(Boolean) && bs58.encode(bytes) === value);
}

function slots({ firstSlot, lastSlot }) {
  check(
    positive(firstSlot) &&
      positive(lastSlot) &&
      lastSlot >= firstSlot &&
      lastSlot - firstSlot < 300,
  );
}

function terms(input) {
  const key = input?.asset === "SOL" ? "lamports" : "amount";
  const limited = Object.hasOwn(input, "slotWindow");
  const { id, asset, sender, recipient, maxFeeLamports, slotWindow } = fields(input, [
    "id",
    "asset",
    "sender",
    "recipient",
    "maxFeeLamports",
    key,
    ...(limited ? ["slotWindow"] : []),
  ]);
  check(
    typeof id === "string" &&
      /^[a-zA-Z0-9_-]{1,128}$/.test(id) &&
      (asset === "SOL" || asset === "USDC"),
  );
  base58(sender, 32);
  base58(recipient, 32);
  check(sender !== recipient && raw(input[key]) && raw(maxFeeLamports));
  if (limited) slots(fields(slotWindow, ["firstSlot", "lastSlot"]));
  return {
    id,
    asset,
    sender,
    recipient,
    maxFeeLamports,
    [key]: input[key],
    ...(limited && { slotWindow: { ...slotWindow } }),
  };
}

// Use the exact compact JSON returned by Response.json. Reject ambiguous
// duplicate fields and cap decoded bytes even when the server omits a length.
async function read(response, url) {
  check(!response.redirected && (!response.url || response.url === url));
  const h = response.headers;
  check(/^application\/json(?:;\s*charset=utf-8)?$/i.test(h.get("content-type")));
  check(/^private,\s*no-store$/i.test(h.get("cache-control")) && !h.has("age"));
  const length = h.get("content-length");
  check(length === null || (/^[1-9]\d{0,3}$/.test(length) && Number(length) <= 4096));
  const reader = response.body.getReader();
  const bytes = new Uint8Array(4096);
  let n = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      check(value instanceof Uint8Array && value.length && n + value.length <= bytes.length);
      bytes.set(value, n);
      n += value.length;
    }
    if (length !== null && !h.has("content-encoding")) check(n === Number(length));
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes.subarray(0, n),
    );
    const data = JSON.parse(text);
    check(JSON.stringify(data) === text);
    return data;
  } finally {
    bytes.fill(0);
    reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

// Never expose provider logs, private review data or untrusted server errors.
function safe(fn) {
  return async (...args) => {
    try {
      return await fn(...args);
    } catch (error) {
      const { message, code } = settlementErrors.find((entry) => error === entry) ?? {
        message: "Check the order status before continuing.",
        code: "CHECK_STATUS",
      };
      throw Object.assign(Error(message), { code });
    }
  };
}

export function createMerchantClient({ expected, csrf, isCurrent }) {
  let order, origin;
  try {
    origin = globalThis.location.origin;
    check(
      new URL(origin).origin === origin &&
        origin.startsWith("https://") &&
        hex(csrf) &&
        typeof isCurrent === "function",
    );
    order = terms(expected);
  } catch {
    throw Error("Invalid checkout context.");
  }
  const { id, asset, sender, recipient, maxFeeLamports, slotWindow } = order;
  const key = asset === "SOL" ? "lamports" : "amount";
  const encoded = JSON.stringify(order);
  let attempted = false,
    sharing = false,
    checkout,
    recoveredDigest,
    evidence,
    fee;

  function current() {
    check(
      isCurrent() === true &&
        globalThis.location.origin === origin &&
        JSON.stringify(terms(expected)) === encoded,
    );
  }

  async function post(action, extra = {}) {
    const url = origin + "/payments/" + action;
    const body = JSON.stringify({ id, ...extra });
    const disclosure = action === "claim" || action === "reconcile";
    check(new TextEncoder().encode(body).length <= (disclosure ? 128 * 1024 : 1024));
    const controller = new AbortController();
    let timer;
    async function request() {
      current();
      const response = await fetch(url, {
        method: "POST",
        mode: "same-origin",
        credentials: "same-origin",
        cache: "no-store",
        referrerPolicy: "strict-origin",
        redirect: "error",
        signal: controller.signal,
        headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
        body,
      });
      const data = await read(response, url);
      current();
      if (disclosure && response.status !== 200) {
        const { error } = fields(data, ["error"]);
        const outcome = settlementErrors.find(
          (entry) => entry.status === response.status && entry.error === error,
        );
        throw outcome ?? unknown;
      }
      check(response.status === (action === "create" ? 201 : 200));
      if (action !== "consume") check(data.id === id && data.asset === asset);
      return data;
    }
    try {
      return await Promise.race([
        request(),
        new Promise((_, reject) => {
          // Verification may fetch collateral and make two reads per provider.
          timer = setTimeout(() => reject(unknown), disclosure ? 60_000 : 12_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  const timing = ["signBy", "settleBy", "firstSlot", "lastSlot"];
  function checkWindow(row) {
    check(
      positive(row.signBy) &&
        positive(row.settleBy) &&
        row.settleBy - row.signBy === 240_000 &&
        row.signBy <= Date.now() + 65_000,
    );
    slots(row);
    if (slotWindow)
      check(row.firstSlot >= slotWindow.firstSlot && row.lastSlot <= slotWindow.lastSlot);
    if (checkout) check(timing.every((k) => row[k] === checkout[k]));
  }

  function validateStatus(row) {
    fields(row, ["id", "asset", "state", ...timing]);
    checkWindow(row);
    check(["open", "expired", "pending", "reconcile", "paid"].includes(row.state));
    const now = Date.now();
    if (row.state === "open") check(now < row.signBy + 5000);
    if (row.state === "expired") check(now >= row.signBy - 5000);
    if (row.state === "pending") check(now < row.settleBy + 5000);
    if (row.state === "reconcile") check(now >= row.settleBy - 5000);
    return Object.freeze(row);
  }

  async function status() {
    return validateStatus(await post("status"));
  }

  async function recoveryStatus() {
    const { recoveryDigest, ...row } = await post("recovery");
    validateStatus(row);
    check(hex(recoveryDigest) && ["pending", "reconcile"].includes(row.state));
    return { recoveryDigest, row };
  }

  // A fresh tab has no signing context. Authenticate the original evidence
  // locally and bind it to this customer's consumed order before any consent
  // prompt. An archive is never authority to create, sign or send a payment.
  async function resume(options) {
    check(!attempted);
    attempted = true;
    const { archive, passphrase } = fields(options, ["archive", "passphrase"]);
    current();
    const unlock = asset === "SOL" ? unlockPaymentRecovery : unlockUsdcPaymentRecovery;
    const saved = await unlock({ archive, passphrase });
    current();
    const { challenge, policy, message, capsule } = saved.review;
    const { expiresAt, issuedAt } = capsule.evidence.receipt;
    check(
      hex(challenge) &&
        policy.sender === sender &&
        policy.recipient === recipient &&
        (asset === "SOL" ? policy.maxLamports : policy.maxAmount) === order[key],
    );
    const { recoveryDigest, row } = await recoveryStatus();
    check(issuedAt >= row.signBy - 75_000 && issuedAt <= row.signBy + 15_000);
    // Match the ledger's challenge, exact transaction, fee limit and windows.
    const digest = await sha256(JSON.stringify([
      "qavvi-order-recovery-v1",
      await sha256(challenge),
      message,
      maxFeeLamports,
      expiresAt,
      row.signBy,
      row.settleBy,
      row.firstSlot,
      row.lastSlot,
    ]));
    current();
    check(digest === recoveryDigest);
    checkout = row;
    recoveredDigest = digest;
    evidence = saved;
    return row;
  }

  function settlement(row) {
    check(positive(row.fee) && BigInt(row.fee) <= BigInt(maxFeeLamports) && positive(row.slot));
    if (fee) check(String(row.fee) === fee);
    const bounds = checkout ?? slotWindow;
    if (bounds) check(row.slot >= bounds.firstSlot && row.slot <= bounds.lastSlot);
  }

  function receipt(row, signature) {
    fields(row, [
      "id",
      "asset",
      "signature",
      "state",
      "slot",
      "fee",
      "creditedAt",
      "transactionUrl",
    ]);
    settlement(row);
    check(
      row.state === "paid" &&
        row.signature === signature &&
        row.transactionUrl === "https://explorer.solana.com/tx/" + signature,
    );
    check(positive(row.creditedAt) && row.creditedAt <= Date.now() + 5000);
    if (checkout)
      check(row.creditedAt >= checkout.signBy - 60_000 && row.creditedAt < checkout.settleBy);
    return Object.freeze(row);
  }

  async function sign(options) {
    check(!attempted);
    attempted = true;
    const { wallet, account, connection, confirm, preflight } = fields(options, [
      "wallet",
      "account",
      "connection",
      "confirm",
      "preflight",
    ]);
    const { rpc, allowDisclosure } = fields(preflight, ["rpc", "allowDisclosure"]);
    check([rpc, allowDisclosure, confirm].every((fn) => typeof fn === "function"));
    const invoke = wallet.features[feature].signTransaction;
    const expectedKey = account.publicKey;
    check(
      expectedKey instanceof Uint8Array &&
        expectedKey.length === 32 &&
        bs58.encode(expectedKey) === sender,
    );
    let expiresAt = Infinity;
    function active() {
      current();
      check(
        options.wallet === wallet &&
          options.account === account &&
          wallet.accounts.includes(account) &&
          account.address === sender,
      );
      check(typeof invoke === "function" && wallet.features[feature].signTransaction === invoke);
      if (checkout) check(Date.now() < Math.min(checkout.signBy, expiresAt));
    }
    active();
    const created = fields(await post("create"), [
      "id",
      "asset",
      "payment",
      "maxFeeLamports",
      ...timing,
    ]);
    checkWindow(created);
    checkout = created;
    active();
    const payment = fields(created.payment, ["sender", "recipient", "challenge", "message", key]);
    check(
      created.maxFeeLamports === maxFeeLamports &&
        payment.sender === sender &&
        payment.recipient === recipient &&
        payment[key] === order[key] &&
        hex(payment.challenge),
    );
    const size = asset === "SOL" ? 152 : 216;
    check(
      typeof payment.message === "string" && payment.message.length === 4 * Math.ceil(size / 3),
    );
    const text = atob(payment.message);
    check(text.length === size && btoa(text) === payment.message);
    const message = Uint8Array.from(text, (c) => c.charCodeAt(0));
    const review = asset === "SOL" ? reviewMainnetPayment : reviewMainnetUsdcPayment;
    const guard = await review({
      sender,
      recipient,
      message,
      challenge: payment.challenge,
      [key]: order[key],
    });
    expiresAt = guard.expiresAt;
    active();
    let reserved = false,
      prompted = false;
    // The SDK rechecks RPC after reservation. Recheck the session and order
    // again at the actual Wallet Standard handoff, without submitting bytes.
    async function prompt(input) {
      check(reserved && !prompted && input.account === account && input.chain === "solana:mainnet");
      prompted = true;
      active();
      const row = await status();
      check(row.state === "pending");
      active();
      const method = wallet.features[feature];
      check(
        wallet.version === "1.0.0" &&
          method.version === "1.0.0" &&
          method.supportedTransactionVersions.includes(0),
      );
      check(
        wallet.chains.includes(input.chain) &&
          account.chains.includes(input.chain) &&
          account.features.includes(feature) &&
          bs58.encode(account.publicKey) === sender,
      );
      return invoke.call(method, input);
    }
    const signedTransaction = await guard.sign({
      wallet: {
        get accounts() {
          return wallet.accounts;
        },
        get version() {
          return wallet.version;
        },
        get chains() {
          return wallet.chains;
        },
        get features() {
          active();
          const method = wallet.features[feature];
          return {
            [feature]: {
              version: method.version,
              supportedTransactionVersions: method.supportedTransactionVersions,
              signTransaction: prompt,
            },
          };
        },
      },
      account,
      connection,
      preflight: {
        maxFeeLamports,
        rpc(...args) {
          active();
          return rpc(...args);
        },
        async allowDisclosure(...args) {
          active();
          const ok = await allowDisclosure(...args);
          active();
          return ok === true;
        },
      },
      async confirm(details) {
        active();
        const { transfer, preflight } = details;
        check(
          details.hardwareVerified === true &&
            preflight.simulated === true &&
            transfer.sender === sender &&
            transfer.recipient === recipient &&
            transfer[key] === order[key],
        );
        fee = preflight.feeLamports;
        check(raw(fee) && BigInt(fee) <= BigInt(maxFeeLamports));
        const ok = await confirm(details);
        active();
        return ok === true;
      },
      async consume(challenge, expiry) {
        active();
        check(!reserved && challenge === payment.challenge && expiry === expiresAt);
        const ack = fields(await post("consume", { challenge, expiresAt }), ["consumed"]);
        active();
        reserved = ack.consumed === true;
        return reserved;
      },
    });
    current();
    check(prompted && signedTransaction.length === size + 65 && signedTransaction[0] === 1);
    const signature = bs58.encode(signedTransaction.slice(1, 65));
    base58(signature, 64);
    evidence = Object.freeze({ signature, review: guard.review });
    return Object.freeze({ ...evidence, signedTransaction });
  }

  // Review plus signature reconstruct a signed transaction. Only share
  // after explicit, separate consent for this action and this merchant.
  async function disclose(action, allowSharing) {
    check(evidence && !sharing && typeof allowSharing === "function");
    if (action === "claim")
      check(Date.now() < checkout.settleBy && (!recoveredDigest || checkout.state === "pending"));
    sharing = true;
    try {
      current();
      check(
        (await allowSharing(Object.freeze({ action, id, asset, recipient, [key]: order[key] }))) ===
          true,
      );
      current();
      if (recoveredDigest) {
        // A different tab might have completed this order during consent.
        const { recoveryDigest, row } = await recoveryStatus();
        check(recoveryDigest === recoveredDigest);
        if (action === "claim") check(row.state === "pending");
      }
      if (action === "claim") check(Date.now() < checkout.settleBy);
      const row = await post(action, evidence);
      if (action === "claim") return receipt(row, evidence.signature);
      fields(row, ["id", "asset", "state", "slot", "fee", "matched", "authorizesCredit"]);
      settlement(row);
      check(
        row.matched === true &&
          row.authorizesCredit === false &&
          ["pending", "reconcile", "paid"].includes(row.state),
      );
      return Object.freeze(row);
    } finally {
      sharing = false;
    }
  }

  return Object.freeze({
    sign: safe(sign),
    resume: safe(resume),
    status: safe(status),
    receipt: safe(async (signature) => {
      base58(signature, 64);
      if (evidence) check(signature === evidence.signature);
      return receipt(await post("receipt"), signature);
    }),
    claim: safe((allowSharing) => disclose("claim", allowSharing)),
    reconcile: safe((allowSharing) => disclose("reconcile", allowSharing)),
  });
}
