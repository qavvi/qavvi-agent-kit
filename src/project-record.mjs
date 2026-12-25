// Offline verification of one public Launchpad record. A valid pair of
// signatures alone establishes neither project continuity nor execution.
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { binary } from "./capsules/finality-core.js";
import { address, amount, fields } from "./capsules/wire.js";

const encoder = new TextEncoder();
const digest = (bytes) => bytesToHex(sha256(bytes));
const commitment = (...parts) => digest(encoder.encode(JSON.stringify(parts)));
const isHash = (value) =>
  typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

const identity = [
  "name",
  "symbol",
  "description",
  "website",
  "treasury",
  "imageHash",
];
const kinds = {
  register: { intent: "Register an existing token", fields: identity },
  launch: {
    intent: "Publish a token launch record",
    fields: [...identity, "uri", "messageHash"],
  },
  update: { intent: "Publish a project update", fields: ["text", "website"] },
  rotation: {
    intent: "Replace the project signing key",
    fields: ["nextKey", "nextFingerprint"],
  },
  treasury: {
    intent: "Approve a treasury payment record",
    fields: [
      "recipient",
      "lamports",
      "feeLamports",
      "expiresAt",
      "receiptHash",
      "messageHash",
    ],
  },
};

function requireValid(ok) {
  if (!ok) throw Error("Invalid Qavvi launchpad v1 record.");
}

export function projectKeyFingerprint(key) {
  return digest(binary(key, [ml_dsa65.lengths.publicKey]));
}

function strictPoint(bytes) {
  const point = ed25519.Point.fromBytes(bytes, false);
  requireValid(point.isTorsionFree() && !point.isSmallOrder());
}

function checkText(text, limit) {
  requireValid(
    typeof text === "string" &&
      text.length <= limit &&
      !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text.replaceAll("\n", "")),
  );
}

function checkUrl(value, limit) {
  checkText(value, limit);
  requireValid(/^https:\/\/[^\s\\]+$/.test(value));
  requireValid(URL.canParse(value));
  const url = new URL(value);
  requireValid(url.hostname.includes(".") && !url.username && !url.password);
}

// Legacy launches can omit the entire split. The buy and sponsorship
// extensions have distinct numeric encodings and cannot occur together.
function checkLaunch(p, required) {
  requireValid(isHash(p.imageHash) && isHash(p.messageHash));
  checkUrl(p.uri, 8192);
  const split = Object.hasOwn(p, "feeWallet");
  if (split) {
    required.push("feeWallet", "feeTable");
    requireValid(
      p.feeWallet === "GRZUThonJgKVM7fjAzSHHX4uaZaenguqvAUiYRv26rNu" &&
        p.feeTable === "Hyif6eWb8x88RVrvjPfabsgRYnwkVnyByEXTVTXbUcyP" &&
        ![p.wallet, p.mint, p.sponsor].includes(p.feeWallet),
    );
  }
  if (Object.hasOwn(p, "buyLamports")) {
    required.push("buyLamports", "buyMinTokens", "buyRecipient");
    requireValid(
      p.buyRecipient === "5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD" &&
        amount(p.buyLamports) <= 10_000_000_000n &&
        amount(p.buyMinTokens) <= 1_000_000_000_000_000n,
    );
  } else if (Object.hasOwn(p, "sponsor")) {
    required.push("sponsor", "sponsorLamports");
    strictPoint(bs58.decode(address(p.sponsor)));
    requireValid(
      new Set([p.wallet, p.mint, p.sponsor]).size === 3 &&
        Number.isSafeInteger(p.sponsorLamports) &&
        p.sponsorLamports > 0 &&
        p.sponsorLamports <= (split ? 6_500_000 : 3_500_000),
    );
  }
}

function readPayload(input, key) {
  // Copy only own data properties, in v1 ASCII order, before inspecting
  // values. Nothing supplied by a caller can customize JSON serialization.
  requireValid(input && typeof input === "object" && !Array.isArray(input));
  const names = Object.keys(input);
  requireValid(
    names.length <= 32 &&
      names.every((k) => /^[a-zA-Z][a-zA-Z0-9]{0,63}$/.test(k)),
  );
  const p = fields(input, names.sort());
  for (const [name, value] of Object.entries(p)) {
    if (name === "previous" && value === null) continue;
    if (name === "expiresAt" || name === "sponsorLamports") {
      requireValid(Number.isSafeInteger(value) && !Object.is(value, -0));
    } else {
      requireValid(
        typeof value === "string" &&
          value.length <= 8192 &&
          value.isWellFormed(),
      );
    }
  }
  requireValid(Object.hasOwn(kinds, p.kind));
  const required = [
    "kind",
    "mint",
    "wallet",
    "createdAt",
    "previous",
    ...kinds[p.kind].fields,
  ];
  address(p.mint);
  address(p.wallet);
  requireValid(typeof p.createdAt === "string" && p.createdAt.length <= 40);
  const created = Date.parse(p.createdAt);
  requireValid(
    Number.isFinite(created) && new Date(created).toISOString() === p.createdAt,
  );
  const origin = p.kind === "register" || p.kind === "launch";
  requireValid(origin ? p.previous === null : isHash(p.previous));

  if (origin || p.kind === "update") {
    if (p.website !== "") checkUrl(p.website, 180);
  }
  if (origin) {
    checkText(p.name, 32);
    checkText(p.description, 500);
    requireValid(
      p.name &&
        p.name === p.name.trim() &&
        !p.name.includes("\n") &&
        encoder.encode(p.name).length <= 32 &&
        /^[A-Z0-9]{1,10}$/.test(p.symbol) &&
        p.treasury === p.wallet,
    );
    if (p.kind === "launch") checkLaunch(p, required);
    else requireValid(p.imageHash === "");
  } else if (p.kind === "update") {
    checkText(p.text, 500);
    requireValid(p.text.trim().length > 0);
  } else if (p.kind === "treasury") {
    requireValid(
      address(p.recipient) !== p.wallet &&
        amount(p.lamports) <= BigInt(Number.MAX_SAFE_INTEGER) &&
        amount(p.feeLamports) < 10_000_000_000_000n &&
        Number.isFinite(new Date(p.expiresAt).valueOf()) &&
        p.expiresAt > created &&
        p.expiresAt - created < 600_000 &&
        isHash(p.messageHash) &&
        isHash(p.receiptHash),
    );
  } else if (p.kind === "rotation") {
    requireValid(
      p.nextKey !== key &&
        projectKeyFingerprint(p.nextKey) === p.nextFingerprint,
    );
  }
  requireValid(
    required.length === names.length &&
      required.every((name) => Object.hasOwn(p, name)),
  );
  requireValid(encoder.encode(JSON.stringify(p)).length <= 16_384);
  return Object.freeze(p);
}

// Order, spelling and punctuation here are part of the signed v1 wire format.
// Fields omitted from the short preview still enter the payload commitment.
const preview = [
  ["name", "Project"],
  ["symbol", "Symbol"],
  ["buyLamports", "Creator purchase budget in lamports"],
  ["buyMinTokens", "Minimum tokens in base units"],
  ["buyRecipient", "Pump buyback fee account"],
  ["sponsor", "Launch fee payer"],
  [
    "sponsorLamports",
    "Launch costs covered in lamports, excluding network fee",
  ],
  ["treasury", "Treasury"],
  ["text", "Update"],
  ["website", "Website"],
  ["recipient", "Recipient"],
  ["lamports", "Amount in lamports"],
  ["feeLamports", "Network fee in lamports"],
  ["expiresAt", "Approval expiry in Unix milliseconds"],
  ["nextFingerprint", "New key SHA-256"],
  ["messageHash", "Transaction message SHA-256"],
  ["receiptHash", "Receipt SHA-256"],
  ["createdAt", "Created"],
  ["previous", "Previous record"],
];

function quote(value) {
  const chars = [...String(value)];
  if (chars.length > 160) chars.splice(160, Infinity, "...");
  return JSON.stringify(chars.join("")).replace(
    /[\p{Cf}\p{Zl}\p{Zp}\u007f-\u009f]/gu,
    (char) => "\\u{" + char.codePointAt(0).toString(16) + "}",
  );
}

function signedBytes(p, fingerprint) {
  const lines = [
    "launchpad.qavvi.xyz | Solana mainnet | Public record v1",
    kinds[p.kind].intent,
    "This message does not submit a transaction.",
    "Token mint " + p.mint,
    "Creator wallet " + p.wallet,
  ];
  if (Object.hasOwn(p, "feeWallet")) {
    lines.push(
      "Pump creator fees locked at launch. Creator 90%, Qavvi 10% for $QAVVI buybacks and burns.",
      "Qavvi fee recipient " + p.feeWallet,
    );
  }
  for (const [name, label] of preview) {
    if (!Object.hasOwn(p, name) || p[name] === null || p[name] === "") continue;
    lines.push(label + " " + quote(p[name]));
    if (name === "expiresAt")
      lines.push("Expires at " + new Date(p.expiresAt).toISOString());
  }
  lines.push("ML-DSA-65 key SHA-256 " + fingerprint);
  lines.push("Payload SHA-256 " + commitment("qavvi.launchpad.payload.v1", p));
  return encoder.encode(lines.join("\n"));
}

export function verifyProjectRecord(record) {
  const envelope = fields(record, [
    "payload",
    "publicKey",
    "signature",
    "walletSignature",
  ]);
  const { publicKey, signature, walletSignature } = envelope;
  const payload = readPayload(envelope.payload, publicKey);
  const key = binary(publicKey, [ml_dsa65.lengths.publicKey]);
  const pq = binary(signature, [ml_dsa65.lengths.signature]);
  const wallet = bs58.decode(payload.wallet);
  const ed = binary(walletSignature, [64]);
  const fingerprint = digest(key);
  const message = signedBytes(payload, fingerprint);
  strictPoint(wallet);
  strictPoint(ed.subarray(0, 32));
  if (
    !ed25519.verify(ed, message, wallet, { zip215: false }) ||
    !ml_dsa65.verify(pq, message, key)
  ) {
    throw Error("Invalid project record signature.");
  }
  const hash = commitment(
    "qavvi.launchpad.record.v1",
    payload,
    publicKey,
    signature,
    walletSignature,
  );
  return Object.freeze({ hash, publicKey, fingerprint, payload });
}
