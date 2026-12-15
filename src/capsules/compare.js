import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import { reviewTransfer } from "./transfer.js";
import { reviewTokenTransfer } from "./token.js";
import { reviewSwap } from "./swap.js";

const maxTransaction = 1232;
const signaturePrefix = 1 + 64;
const maxMessage = maxTransaction - signaturePrefix;
const equal = (a, b) =>
  a.length === b.length && a.every((value, index) => value === b[index]);

function snapshot(value, limit) {
  if (
    !(value instanceof Uint8Array) ||
    value.length < 1 ||
    value.length > limit
  )
    throw Error("Expected bounded Solana bytes.");
  return new Uint8Array(value);
}

// The trusted side always passes through the normal strict policy decoder.
// Never infer a policy from a candidate or try to approve it with relaxed caps.
function original(bytes, policy) {
  const kind = policy && Object.getOwnPropertyDescriptor(policy, "kind")?.value;
  if (kind === "spl-transfer") return reviewTokenTransfer(bytes, policy);
  if (kind === "raydium-swap") return reviewSwap(bytes, policy);
  return reviewTransfer(bytes, policy);
}

function requireWire(condition) {
  if (!condition) throw Error("Malformed or unsupported Solana transaction.");
}

// Framing only. A wallet may return a well-formed transaction outside the
// supported instruction set. Validate the whole envelope before reporting
// signature status, without resolving lookup tables or authorizing a program.
function framing(bytes) {
  let offset = 0;
  function take(n) {
    requireWire(n <= bytes.length - offset);
    offset += n;
    return bytes.subarray(offset - n, offset);
  }
  const byte = () => take(1)[0];
  function count() {
    // Only canonical short_vec lengths. No third byte can fit in a packet.
    const first = byte();
    if (first < 128) return first;
    const second = byte();
    requireWire(second > 0 && second < 128);
    return (first & 127) | (second << 7);
  }
  const v0 = bytes[0] === 0x80;
  if (v0) offset++;
  requireWire(byte() === 1 && byte() === 0);
  const readonly = byte();
  const keyCount = count();
  requireWire(keyCount > readonly && keyCount <= Math.floor(bytes.length / 32));
  const keys = Array.from({ length: keyCount }, () => bs58.encode(take(32)));
  requireWire(new Set(keys).size === keys.length);
  const recentBlockhash = bs58.encode(take(32));
  const instructions = count();
  let highestIndex = 0,
    single;
  for (let i = 0; i < instructions; i++) {
    const program = byte();
    requireWire(program > 0 && program < keyCount);
    const accounts = take(count());
    for (const index of accounts) highestIndex = Math.max(highestIndex, index);
    const data = take(count());
    if (instructions === 1) single = { program, accounts, data };
  }
  const lookups = v0 ? count() : 0;
  let total = keyCount;
  for (let i = 0; i < lookups; i++) {
    take(32);
    const loaded = take(count()).length + take(count()).length;
    requireWire(loaded > 0);
    total += loaded;
  }
  requireWire(offset === bytes.length && total <= 256 && highestIndex < total);
  return {
    format: v0 ? "v0" : "legacy",
    keys,
    readonly,
    recentBlockhash,
    instructions,
    single,
    lookups,
  };
}

function checkSignature(signature, bytes, sender) {
  if (signature.every((b) => b === 0)) return "unsigned";
  const payer = bs58.decode(sender);
  const invalid = "Invalid Solana transaction signature.";
  if (!ed25519.verify(signature, bytes, payer, { zip215: false }))
    throw Error(invalid);
  const r = ed25519.Point.fromBytes(signature.subarray(0, 32));
  if (
    !ed25519.Point.fromBytes(payer).isTorsionFree() ||
    !r.isTorsionFree() ||
    r.isSmallOrder()
  )
    throw Error(invalid);
  return "verified";
}

// The signer already has its own label. SPL instructions contain token
// account addresses, so never present an inferred destination wallet owner.
const layouts = {
  sol: { labels: [null, "Recipient"], tag: 4 },
  "spl-transfer": {
    labels: ["Source account", "Mint", "Destination account", null],
    tag: 1,
  },
  "raydium-swap": {
    labels: [
      null,
      "Authority",
      "Pool config",
      "Pool",
      "Source account",
      "Destination account",
      "Input vault",
      "Output vault",
      "Input token program",
      "Output token program",
      "Input mint",
      "Output mint",
      "Observation account",
    ],
    tag: 8,
  },
};

function explain(review, before, after) {
  const changes = [];
  function change(field, from, to) {
    if (from !== to)
      changes.push(
        Object.freeze({ field, before: String(from), after: String(to) }),
      );
  }
  function unknown() {
    change(
      "Message bytes",
      "Reviewed message",
      "Different or unsupported message. Do not sign.",
    );
    return changes;
  }
  if (!after) return unknown();
  change("Message format", before.format, after.format);
  change("Sender", before.keys[0], after.keys[0]);
  change("Recent blockhash", before.recentBlockhash, after.recentBlockhash);
  change("Instructions", before.instructions, after.instructions);
  const a = before.single,
    b = after.single;
  if (!b || after.lookups) return unknown();
  change("Program", before.keys[a.program], after.keys[b.program]);

  // Only label instruction arguments when the program, discriminator, exact
  // account roles and payload shape still agree with the reviewed instruction.
  const { labels, tag } = layouts[review.kind ?? "sol"];
  if (
    before.keys.length !== after.keys.length ||
    before.readonly !== after.readonly ||
    a.program !== b.program ||
    before.keys[a.program] !== after.keys[b.program] ||
    !equal(a.accounts, b.accounts) ||
    a.data.length !== b.data.length ||
    !equal(a.data.subarray(0, tag), b.data.subarray(0, tag))
  )
    return unknown();
  for (const [i, label] of labels.entries()) {
    if (label)
      change(label, before.keys[a.accounts[i]], after.keys[b.accounts[i]]);
  }
  const data = new DataView(
    b.data.buffer,
    b.data.byteOffset,
    b.data.byteLength,
  );
  if (review.kind === "spl-transfer") {
    change(
      "Amount (base units)",
      review.amount,
      data.getBigUint64(1, true).toString(),
    );
    change("Mint decimals", review.decimals, data.getUint8(9));
  } else if (review.kind === "raydium-swap") {
    change(
      "Input amount (base units)",
      review.amountIn,
      data.getBigUint64(8, true).toString(),
    );
    change(
      "Minimum output (base units)",
      review.minimumAmountOut,
      data.getBigUint64(16, true).toString(),
    );
  } else {
    change(
      "Amount (lamports)",
      review.lamports,
      data.getBigUint64(4, true).toString(),
    );
  }
  return changes.length ? changes : unknown();
}

export function compareSolanaMessage({
  message,
  policy,
  candidate,
  format = "message",
}) {
  if (format !== "message" && format !== "transaction")
    throw Error("Invalid Solana comparison format.");
  const before = snapshot(message, maxMessage);
  const wire = format === "transaction";
  const input = snapshot(candidate, wire ? maxTransaction : maxMessage);
  const review = original(before, policy);
  const after = wire ? input.subarray(signaturePrefix) : input;
  let signature = "absent",
    layout;
  if (wire) {
    requireWire(input[0] === 1);
    layout = framing(after);
    signature = checkSignature(
      input.subarray(1, signaturePrefix),
      after,
      layout.keys[0],
    );
  }
  const matches = equal(before, after);
  if (!matches && !wire) {
    // Raw messages may be arbitrary bytes. A failed decode can only lead
    // to a generic mismatch. Full transaction framing errors always throw.
    try {
      layout = framing(after);
    } catch {}
  }
  const changes = matches ? [] : explain(review, framing(before), layout);
  return Object.freeze({ matches, signature, changes: Object.freeze(changes) });
}
