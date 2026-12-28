// Offline inspection of the canonical legacy transaction from @pq402xyz/sdk
// 0.9.1. The caller authenticates the authorization and supplies independent
// terms. These bytes alone cannot establish the cluster, freshness or execution.
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { blake3 } from "@noble/hashes/blake3.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { wallet } from "./payment-terms.js";
import { associatedTokenAddress, TOKEN_PROGRAM_ID } from "./token.js";
import { usdcMint } from "./usdc-terms.js";
import { address, amount, fields } from "./wire.js";

const system = "11111111111111111111111111111111";
const memo = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr";
const budget = "ComputeBudget111111111111111111111111111111";
const units = 100_000;
const domain = utf8ToBytes("pq402-bridge-transaction-v1\0");
const placeholder = "0".repeat(64);

function check(ok, reason = "Unexpected PQ402 Bridge transaction contents.") {
  if (!ok) throw Error(reason);
}

function positive(value) {
  return amount(typeof value === "bigint" ? String(value) : value);
}

function recipients({ payer, payTo, amount: total, splits }) {
  const value = positive(total);
  if (splits === undefined) {
    check(wallet(payTo) !== payer, "Payer cannot be a recipient.");
    return [{ payTo, amount: value }];
  }
  const invalid = "Invalid PQ402 split payment.";
  check(
    Array.isArray(splits) &&
      [2, 3].includes(splits.length) &&
      Reflect.ownKeys(splits).length === splits.length + 1,
    invalid,
  );
  const shares = Array.from({ length: splits.length }, (_, index) => {
    const entry = Object.getOwnPropertyDescriptor(splits, index);
    check(entry?.enumerable && entry.value, invalid);
    const names = ["payTo", "amount"];
    if (Object.hasOwn(entry.value, "bps")) names.push("bps");
    const share = fields(entry.value, names);
    wallet(share.payTo);
    share.amount = positive(share.amount);
    return share;
  });
  check(
    shares[0].payTo === payTo &&
      new Set([payer, ...shares.map((s) => s.payTo)]).size ===
        shares.length + 1 &&
      shares.reduce((sum, s) => sum + s.amount, 0n) === value,
    invalid,
  );
  // Checkout splits also carry basis points. The first recipient gets
  // the remainder after all other shares have been rounded down.
  if (shares.some((s) => Object.hasOwn(s, "bps"))) {
    check(
      shares.every(
        ({ bps, amount }, index) =>
          Number.isInteger(bps) &&
          bps > 0 &&
          bps < 10_000 &&
          (index === 0 || (value * BigInt(bps)) / 10_000n === amount),
      ) && shares.reduce((sum, s) => sum + s.bps, 0) === 10_000,
      invalid,
    );
  }
  return shares;
}

// Match the complete message in order. All supported counts fit in one
// shortvec byte. Never use a wire count to allocate or skip over data.
function inspectMessage(message, expected, signed) {
  const names = [
    "payer",
    "payTo",
    "asset",
    "amount",
    "recentBlockhash",
    "authorizationHash",
  ];
  for (const name of ["splits", "reference", "computeUnitPrice"])
    if (Object.hasOwn(expected, name)) names.push(name);
  const terms = fields(expected, names);
  const {
    payer,
    asset,
    recentBlockhash,
    authorizationHash,
    reference,
    computeUnitPrice = 10_000n,
  } = terms;
  const usdc = asset === "USDC";
  check(usdc || asset === "SOL", "Expected a SOL or USDC payment.");
  check(
    typeof authorizationHash === "string" &&
      /^[0-9a-f]{64}$/.test(authorizationHash) &&
      (!signed || authorizationHash !== placeholder),
    "Invalid PQ402 authorization hash.",
  );
  wallet(payer);
  address(recentBlockhash);
  const price =
    computeUnitPrice === 0n || computeUnitPrice === "0"
      ? 0n
      : positive(computeUnitPrice);
  const shares = recipients(terms);
  const account = (owner) =>
    usdc ? associatedTokenAddress(owner, usdcMint) : owner;
  const source = account(payer);
  const destinations = shares.map((s) => account(s.payTo));
  const writable = usdc
    ? [payer, source, ...destinations]
    : [payer, ...destinations];
  const readonly = usdc
    ? [usdcMint, TOKEN_PROGRAM_ID, memo, budget]
    : [system, memo, budget];
  if (reference !== undefined) {
    check(
      !shares.some((s) => s.payTo === reference),
      "Invalid PQ402 reference.",
    );
    readonly.push(address(reference));
  }
  const keys = [...writable, ...readonly];
  check(new Set(keys).size === keys.length, "Duplicate PQ402 accounts.");

  let offset = 0;
  const view = new DataView(message.buffer, message.byteOffset, message.length);
  function match(bytes) {
    for (const byte of bytes) check(message[offset++] === byte);
  }
  function readU64() {
    check(offset + 8 <= message.length);
    const value = view.getBigUint64(offset, true);
    offset += 8;
    return value;
  }
  function instruction(program, accounts, size) {
    match([keys.indexOf(program), accounts.length, ...accounts, size]);
  }

  match([1, 0, readonly.length, keys.length]);
  for (const key of keys) match(bs58.decode(key));
  match(bs58.decode(recentBlockhash));
  match([shares.length + 3]);
  instruction(budget, [], 5);
  match([2]);
  check(offset + 4 <= message.length && view.getUint32(offset, true) === units);
  offset += 4;
  instruction(budget, [], 9);
  match([3]);
  check(readU64() === price, "Unexpected PQ402 compute unit price.");
  const instructions = [
    { type: "compute-unit-limit", units },
    { type: "compute-unit-price", microLamports: String(price) },
  ];
  for (const [i, share] of shares.entries()) {
    const destination = destinations[i];
    const to = keys.indexOf(destination);
    const tagged = i === 0 && reference !== undefined;
    const accounts = usdc ? [1, keys.indexOf(usdcMint), to, 0] : [0, to];
    if (tagged) accounts.push(keys.length - 1);
    instruction(usdc ? TOKEN_PROGRAM_ID : system, accounts, usdc ? 10 : 12);
    match(usdc ? [12] : [2, 0, 0, 0]);
    const value = readU64();
    check(value === share.amount, "Unexpected PQ402 transfer amount.");
    if (usdc) match([6]);
    instructions.push({
      type: "transfer",
      asset,
      authority: payer,
      source,
      destination,
      amount: String(value),
      ...(tagged && { reference }),
    });
  }
  const data = utf8ToBytes("pq402:" + authorizationHash);
  instruction(memo, [], data.length);
  match(data);
  check(offset === message.length);
  instructions.push({ type: "memo", authorizationHash });

  // The last 64 bytes are now proven to be the hash in the only memo.
  // The authorization commits to a message with that slot set to ASCII '0'.
  const open = concatBytes(domain, message);
  open.fill(0x30, open.length - 64);
  return {
    payer,
    recentBlockhash,
    authorizationHash,
    instructions: Object.freeze(instructions.map(Object.freeze)),
    transactionDigest: bytesToHex(sha256(open)),
    transactionBlake3: bytesToHex(blake3(open)),
    messageSha256: bytesToHex(sha256(message)),
    messageBlake3: bytesToHex(blake3(message)),
    priorityFeeLamports: String(
      (price * BigInt(units) + 999_999n) / 1_000_000n,
    ),
  };
}

function inspect(input, expected, signed) {
  check(
    input instanceof Uint8Array &&
      ArrayBuffer.isView(input) &&
      input.buffer instanceof ArrayBuffer &&
      input.byteLength > 65 &&
      input.byteLength <= 1232,
    "Expected bounded PQ402 transaction bytes.",
  );
  const wire = new Uint8Array(input);
  check(wire[0] === 1);
  const signature = wire.subarray(1, 65);
  const message = wire.subarray(65);
  const inspection = inspectMessage(message, expected, signed);
  if (!signed) {
    check(
      signature.every((byte) => byte === 0),
      "Expected an unsigned draft.",
    );
    return Object.freeze(inspection);
  }
  const invalid = "Invalid PQ402 payer signature.";
  const key = bs58.decode(inspection.payer);
  check(ed25519.verify(signature, message, key, { zip215: false }), invalid);
  const r = ed25519.Point.fromBytes(signature.subarray(0, 32));
  check(!r.isSmallOrder() && r.isTorsionFree(), invalid);
  return Object.freeze({ ...inspection, signature: bs58.encode(signature) });
}

export function inspectPQ402Wire(signed, expected) {
  return inspect(signed, expected, true);
}

// Deliberately separate from signed verification. A review draft has a zero
// hash slot. The subsequent wallet request must carry the authorization hash.
export function inspectUnsignedPQ402Wire(unsigned, expected) {
  return inspect(unsigned, expected, false);
}
