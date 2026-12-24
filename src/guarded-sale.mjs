// Local, bilateral sale rehearsal. Both signers must agree on one exact
// Solana message. The two existing token accounts are canonical ATAs.
import {
  deriveMlDsa44Address,
  inspectTypedTransaction,
} from "./capsules/typed-signers.js";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { concatBytes } from "@noble/hashes/utils.js";
import { assertLaunchGuard, launchGuardAta } from "./launch-guard.mjs";
import { address, amount, fields } from "./capsules/wire.js";
import { TOKEN_PROGRAM_ID } from "./capsules/token.js";
import { copyBytes, equalBytes } from "./capsules/vector-v1.js";

const system = "11111111111111111111111111111111";
const messageOffset = 1 + 64 * 2;
const byte = (...values) => Uint8Array.of(...values);

function check(ok, why) {
  if (!ok) throw Error(why);
}

function signer(addressText, typedKey) {
  if (typedKey) {
    check(
      deriveMlDsa44Address(typedKey).address === addressText,
      "Unexpected ML-DSA-44 sale signer.",
    );
    return Object.freeze({
      address: addressText,
      writable: true,
      signer: true,
    });
  }
  const point = ed25519.Point.fromBytes(bs58.decode(address(addressText)));
  check(!point.isSmallOrder() && point.isTorsionFree(), "Invalid sale signer.");
  return Object.freeze({ address: addressText, writable: true, signer: true });
}

function raw(text) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, amount(text), true);
  return bytes;
}

function salePlan(policy, condition, terms, typedKeys) {
  const assertion = assertLaunchGuard(policy, condition);
  const t = fields(terms, [
    "buyer",
    "seller",
    "lamports",
    "amount",
    "decimals",
    "blockhash",
  ]);
  const buyer = signer(t.buyer, typedKeys?.buyer);
  const seller = signer(t.seller, typedKeys?.seller);
  const mint = assertion.keys[1];
  const program = Object.hasOwn(policy, "tokenProgram")
    ? policy.tokenProgram
    : TOKEN_PROGRAM_ID;
  const source = launchGuardAta(seller.address, mint.address, program);
  const destination = launchGuardAta(buyer.address, mint.address, program);
  check(
    Number.isInteger(t.decimals) &&
      t.decimals >= 0 &&
      t.decimals <= 18 &&
      !Object.is(t.decimals, -0),
    "Invalid mint decimals.",
  );
  const accounts = [
    buyer.address,
    seller.address,
    source,
    destination,
    assertion.program,
    ...assertion.keys.map((k) => k.address),
    system,
    program,
    policy.creator,
  ];
  check(
    new Set(accounts).size === accounts.length,
    "Aliased guarded sale accounts.",
  );
  const pay = Object.freeze({
    program: system,
    keys: Object.freeze([buyer, Object.freeze({ ...seller, signer: false })]),
    data: concatBytes(byte(2, 0, 0, 0), raw(t.lamports)),
  });
  const token = (address) =>
    Object.freeze({ address, writable: true, signer: false });
  const sell = Object.freeze({
    program,
    keys: Object.freeze([
      token(source),
      mint,
      token(destination),
      Object.freeze({ ...seller, writable: false }),
    ]),
    data: concatBytes(byte(12), raw(t.amount), byte(t.decimals)),
  });
  // Re-derive both ATAs and check their live token authorities in the VM.
  // A canonical address alone does not guarantee its owner never changed.
  const saleCheck = Object.freeze({
    program: assertion.program,
    keys: Object.freeze([
      ...assertion.keys,
      ...[buyer, seller, sell.keys[0], sell.keys[2]].map((k) =>
        Object.freeze({ ...k, writable: false }),
      ),
    ]),
    data: concatBytes(byte(7), assertion.data.subarray(1), byte(t.decimals)),
  });
  return {
    ixs: Object.freeze([saleCheck, pay, sell]),
    blockhash: bs58.decode(address(t.blockhash)),
    signers: [buyer.address, seller.address],
  };
}

// The seller is writable as a SOL recipient and a signer as the token owner.
// Solana unions privileges across the transaction. This builder admits no
// other instructions, additional signers, delegates or address lookups.
export function guardedSaleInstructions(policy, condition, terms) {
  return salePlan(policy, condition, terms).ixs;
}

// Match Rust solana-message ordering within each privilege class.
function compareKeys(a, b) {
  const x = bs58.decode(a),
    y = bs58.decode(b);
  for (let i = 0; i < 32; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return 0;
}

function saleKeys({ ixs, signers }) {
  const [assertion, pay, sell] = ixs;
  const writes = [sell.keys[0].address, sell.keys[2].address].sort(compareKeys);
  const reads = [
    ...assertion.keys.slice(0, 3).map((k) => k.address),
    assertion.program,
    pay.program,
    sell.program,
  ].sort(compareKeys);
  const keys = [...signers, ...writes, ...reads];
  return { keys, readonly: reads.length };
}

function serialize(plan) {
  const { ixs, blockhash } = plan;
  const { keys, readonly } = saleKeys(plan);
  // All counts in this fixed 3-instruction layout have one-byte shortvecs.
  const wire = concatBytes(
    byte(2),
    new Uint8Array(128),
    byte(2, 0, readonly, keys.length),
    ...keys.map((k) => bs58.decode(k)),
    blockhash,
    byte(ixs.length),
    ...ixs.map((ix) =>
      concatBytes(
        byte(
          keys.indexOf(ix.program),
          ix.keys.length,
          ...ix.keys.map((k) => keys.indexOf(k.address)),
          ix.data.length,
        ),
        ix.data,
      ),
    ),
  );
  check(wire.length <= 1232, "Guarded sale exceeds packet limit.");
  return wire;
}

export function buildGuardedSale(policy, condition, terms) {
  return serialize(salePlan(policy, condition, terms));
}

// Caller must independently supply the expected policy, quote and blockhash.
// A match proves both approvals, never current lock state or settlement.
export function verifyGuardedSale(policy, condition, terms, wire) {
  const plan = salePlan(policy, condition, terms);
  const expected = serialize(plan);
  const bytes = copyBytes(wire, expected.length);
  const message = bytes.subarray(messageOffset);
  check(
    bytes[0] === 2 && equalBytes(message, expected.subarray(messageOffset)),
    "Unexpected guarded sale transaction.",
  );
  plan.signers.forEach((key, i) => {
    const start = 1 + 64 * i;
    check(
      ed25519.verify(
        bytes.subarray(start, start + 64),
        message,
        bs58.decode(key),
        { zip215: false },
      ),
      i === 0 ? "Invalid buyer signature." : "Invalid seller signature.",
    );
  });
  return true;
}

// Offline SIMD-0759 rehearsal. Changing signer schemes changes the accounts,
// including both ATAs. Rebuild instead of relabeling an Ed25519 transaction.
function typedPlan(policy, condition, terms, publicKeys) {
  const input = fields(publicKeys, ["buyer", "seller"]);
  const buyer = copyBytes(input.buyer, 1312),
    seller = copyBytes(input.seller, 1312);
  const plan = salePlan(policy, condition, terms, { buyer, seller });
  const { ixs, blockhash, signers } = plan;
  const { keys, readonly } = saleKeys(plan);
  const u32 = (n) => byte(n, n >>> 8, n >>> 16, n >>> 24);
  const message = concatBytes(
    byte(130, 2, 0, readonly),
    u32(12),
    blockhash,
    byte(ixs.length, keys.length),
    ...keys.map((k) => bs58.decode(k)),
    u32(200000),
    u32(16 * 1024 * 1024),
    ...ixs.map((ix) =>
      byte(
        keys.indexOf(ix.program),
        ix.keys.length,
        ix.data.length,
        ix.data.length >>> 8,
      ),
    ),
    ...ixs.map((ix) =>
      concatBytes(
        byte(...ix.keys.map((k) => keys.indexOf(k.address))),
        ix.data,
      ),
    ),
  );
  return { message, signers, publicKeys: [buyer, seller] };
}

export function guardedSaleV2Challenge(policy, condition, terms, publicKeys) {
  const { message, signers } = typedPlan(policy, condition, terms, publicKeys);
  return {
    message,
    buyerContext: bs58.decode(signers[0]),
    sellerContext: bs58.decode(signers[1]),
  };
}

export function assembleGuardedSaleV2(
  policy,
  condition,
  terms,
  publicKeys,
  signatures,
) {
  const { message, publicKeys: keys } = typedPlan(
    policy,
    condition,
    terms,
    publicKeys,
  );
  const { buyer, seller } = fields(signatures, ["buyer", "seller"]);
  const wire = concatBytes(
    message,
    ...keys.map((key, i) =>
      concatBytes(
        byte(1, deriveMlDsa44Address(key).bump),
        key,
        copyBytes(i === 0 ? buyer : seller, 2420),
      ),
    ),
  );
  inspectTypedTransaction(wire);
  return wire;
}

export function verifyGuardedSaleV2(
  policy,
  condition,
  terms,
  publicKeys,
  wire,
) {
  const { message, publicKeys: keys } = typedPlan(
    policy,
    condition,
    terms,
    publicKeys,
  );
  const bytes = copyBytes(wire, message.length + 2 * 3734);
  check(
    equalBytes(bytes.subarray(0, message.length), message),
    "Unexpected guarded sale v2 message.",
  );
  keys.forEach((key, i) => {
    const start = message.length + i * 3734;
    check(
      bytes[start] === 1 &&
        bytes[start + 1] === deriveMlDsa44Address(key).bump &&
        equalBytes(bytes.subarray(start + 2, start + 1314), key),
      "Unexpected typed signer record.",
    );
  });
  inspectTypedTransaction(bytes);
  return true;
}
