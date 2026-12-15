import bs58 from "bs58";

// The only allowed layout is a single SystemProgram.transfer with no extra
// accounts. Offsets are relative to the header, after the optional v0 tag.
const blockhashOffset = 4 + 3 * 32;
const instructionOffset = blockhashOffset + 32;
const instruction = [
  1, // one instruction
  2, // System Program, static key 2
  2,
  0,
  1, // two accounts, payer then recipient
  12,
  2,
  0,
  0,
  0, // 12 data bytes, Transfer discriminator (u32 LE)
];
const amountOffset = instructionOffset + instruction.length;
const legacyLength = amountOffset + 8;
const v0Length = legacyLength + 2; // version prefix plus empty lookup table list
const fields = ["genesisHash", "sender", "recipient", "maxLamports"];

function requireField(ok, message) {
  if (!ok) throw new Error(message);
}

function decode32(value, name) {
  const error = "Invalid Solana " + name + ".";
  requireField(
    typeof value === "string" && value.length >= 32 && value.length <= 44,
    error,
  );
  const bytes = bs58.decodeUnsafe(value);
  requireField(
    bytes?.length === 32 &&
      bytes.some((b) => b !== 0) &&
      bs58.encode(bytes) === value,
    error,
  );
  return bytes;
}

function amount(value) {
  requireField(
    typeof value === "string" &&
      /^[1-9][0-9]{0,19}$/.test(value) &&
      BigInt(value) <= 0xffff_ffff_ffff_ffffn,
    "Lamports must be a positive decimal u64 string.",
  );
  return BigInt(value);
}

function accounts(sender, recipient) {
  requireField(sender !== recipient, "Transfer accounts must differ.");
  return [decode32(sender, "sender"), decode32(recipient, "recipient")];
}

// A Solana message contains a recent blockhash, not the cluster genesis hash.
// The caller must pin the cluster independently and check blockhash freshness.
export function normalizePolicy(value) {
  const error = "Invalid Solana transfer policy.";
  requireField(
    value &&
      Object.getPrototypeOf(value) === Object.prototype &&
      Reflect.ownKeys(value).length === fields.length,
    error,
  );
  const policy = {};
  for (const name of fields) {
    const descriptor = Object.getOwnPropertyDescriptor(value, name);
    requireField(
      descriptor?.enumerable && Object.hasOwn(descriptor, "value"),
      error,
    );
    policy[name] = descriptor.value;
  }
  decode32(policy.genesisHash, "genesis hash");
  accounts(policy.sender, policy.recipient);
  amount(policy.maxLamports);
  return Object.freeze(policy);
}

export function createTransferMessage({
  sender,
  recipient,
  lamports,
  recentBlockhash,
  format = "legacy",
}) {
  requireField(
    format === "legacy" || format === "v0",
    "Unsupported Solana message format.",
  );
  const [payer, destination] = accounts(sender, recipient);
  const prefix = format === "v0" ? 1 : 0;
  const bytes = new Uint8Array(prefix ? v0Length : legacyLength);
  if (prefix) bytes[0] = 0x80;
  bytes.set([1, 0, 1, 3], prefix); // one writable signer, one read-only unsigned account, three keys
  bytes.set(payer, prefix + 4);
  bytes.set(destination, prefix + 36);
  // Static key 2 is all zeroes, the System Program. The v0 suffix stays zero.
  bytes.set(
    decode32(recentBlockhash, "recent blockhash"),
    prefix + blockhashOffset,
  );
  bytes.set(instruction, prefix + instructionOffset);
  new DataView(bytes.buffer).setBigUint64(
    prefix + amountOffset,
    amount(lamports),
    true,
  );
  return bytes;
}

export function reviewTransfer(message, policy) {
  const error =
    "Expected one native SOL transfer matching the reviewed accounts.";
  requireField(
    message instanceof Uint8Array &&
      (message.length === legacyLength || message.length === v0Length),
    error,
  );
  const bytes = new Uint8Array(message);
  const { sender, recipient, maxLamports } = normalizePolicy(policy);
  const prefix = bytes.length === v0Length ? 1 : 0;
  const format = prefix ? "v0" : "legacy";
  const recentBlockhash = bs58.encode(
    bytes.subarray(prefix + blockhashOffset, prefix + instructionOffset),
  );
  const value = new DataView(bytes.buffer).getBigUint64(
    prefix + amountOffset,
    true,
  );
  requireField(
    value <= BigInt(maxLamports),
    "Transfer exceeds the lamport limit.",
  );
  const result = {
    format,
    sender,
    recipient,
    lamports: value.toString(),
    recentBlockhash,
  };
  // Reconstruct and compare every byte. Even an alternative compact length,
  // layout, account permission, instruction index or lookup count fails closed.
  const expected = createTransferMessage(result);
  requireField(
    bytes.length === expected.length &&
      expected.every((b, i) => b === bytes[i]),
    error,
  );
  return Object.freeze(result);
}
