import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";

function requireValue(ok, message = "Unsupported Solana instruction layout.") {
  if (!ok) throw Error(message);
}

export function fields(value, names) {
  const error = "Unexpected policy fields.";
  requireValue(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === names.length,
    error,
  );
  return Object.fromEntries(
    names.map((name) => {
      const entry = Object.getOwnPropertyDescriptor(value, name);
      requireValue(entry?.enumerable && Object.hasOwn(entry, "value"), error);
      return [name, entry.value];
    }),
  );
}

export function address(value) {
  const error = "Invalid Solana address.";
  requireValue(
    typeof value === "string" && value.length >= 32 && value.length <= 44,
    error,
  );
  const bytes = bs58.decodeUnsafe(value);
  requireValue(
    bytes?.length === 32 &&
      bytes.some((x) => x !== 0) &&
      bs58.encode(bytes) === value,
    error,
  );
  return value;
}

export function amount(value) {
  requireValue(
    typeof value === "string" &&
      /^[1-9][0-9]{0,19}$/.test(value) &&
      BigInt(value) <= 0xffff_ffff_ffff_ffffn,
    "Expected a positive decimal u64 amount.",
  );
  return BigInt(value);
}

const marker = new TextEncoder().encode("ProgramDerivedAddress");
export function pda(seeds, program) {
  return findPda(seeds, program).address;
}
export function findPda(seeds, program) {
  requireValue(
    Array.isArray(seeds) &&
      seeds.length < 16 &&
      seeds.every((s) => s instanceof Uint8Array && s.length <= 32),
  );
  const pubkey = bs58.decode(address(program));
  for (let bump = 255; bump >= 0; bump--) {
    const hasher = sha256.create();
    for (const seed of seeds) hasher.update(seed);
    const digest = hasher
      .update(Uint8Array.of(bump))
      .update(pubkey)
      .update(marker)
      .digest();
    try {
      ed25519.Point.fromBytes(digest, true);
    } catch {
      return { address: bs58.encode(digest), bump };
    }
  }
  throw Error("No valid program address.");
}

// Only the supported single-instruction formats: no multi-byte shortvec,
// additional signers, unused static keys, extra instructions or lookup tables.
// Resolve indices and permissions, independent of key order within each group.
export function parseInstruction(message) {
  requireValue(message instanceof Uint8Array && message.length <= 1167);
  const bytes = new Uint8Array(message);
  let cursor = 0;
  function take(n) {
    requireValue(cursor + n <= bytes.length);
    const value = bytes.subarray(cursor, cursor + n);
    cursor += n;
    return value;
  }
  function count() {
    const n = take(1)[0];
    requireValue(n < 128);
    return n;
  }
  const v0 = bytes[0] === 0x80;
  if (v0) cursor++;
  requireValue(count() === 1 && count() === 0);
  const readonly = count(),
    length = count();
  requireValue(readonly >= 1 && readonly < length && length <= 32);
  const keys = Array.from({ length }, (_, index) =>
    Object.freeze({
      address: address(bs58.encode(take(32))),
      writable: index < length - readonly,
      signer: index === 0,
    }),
  );
  requireValue(new Set(keys.map((k) => k.address)).size === length);
  const recentBlockhash = address(bs58.encode(take(32)));
  requireValue(count() === 1);
  const id = count();
  requireValue(id < length && !keys[id].writable);
  const used = new Set([id]);
  const accounts = Array.from(take(count()), (index) => {
    requireValue(index < length && index !== id);
    used.add(index);
    return keys[index];
  });
  requireValue(used.size === length);
  const data = take(count());
  if (v0) requireValue(count() === 0);
  requireValue(cursor === bytes.length);
  return Object.freeze({
    format: v0 ? "v0" : "legacy",
    sender: keys[0].address,
    recentBlockhash,
    program: keys[id].address,
    accounts: Object.freeze(accounts),
    data,
  });
}

export function encodeInstruction({
  sender,
  format = "legacy",
  recentBlockhash,
  program,
  accounts,
  data,
}) {
  requireValue(
    (format === "legacy" || format === "v0") &&
      sender !== program &&
      Array.isArray(accounts) &&
      accounts.length < 128 &&
      data instanceof Uint8Array &&
      data.length < 128,
  );
  const keys = new Map([
    [address(sender), true],
    [address(program), false],
  ]);
  for (const meta of accounts) {
    const key = address(meta.address);
    requireValue(
      key !== program &&
        meta.signer === (key === sender) &&
        typeof meta.writable === "boolean" &&
        (!keys.has(key) || keys.get(key) === meta.writable),
    );
    keys.set(key, meta.writable);
  }
  const ordered = [...keys.keys()].sort(
    (a, b) => Number(keys.get(b)) - Number(keys.get(a)),
  );
  const v0 = format === "v0";
  const message = Uint8Array.from([
    ...(v0 ? [128] : []),
    1,
    0,
    ordered.filter((k) => !keys.get(k)).length,
    ordered.length,
    ...ordered.flatMap((k) => Array.from(bs58.decode(k))),
    ...bs58.decode(address(recentBlockhash)),
    1,
    ordered.indexOf(program),
    accounts.length,
    ...accounts.map((k) => ordered.indexOf(k.address)),
    data.length,
    ...data,
    ...(v0 ? [0] : []),
  ]);
  parseInstruction(message);
  return message;
}
