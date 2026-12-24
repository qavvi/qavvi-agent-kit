// Offline Launch Guard v1. The fixture program has no production deployment.
// No signer, RPC or broadcast. Amounts and nonces are decimal u64 strings.
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { concatBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { address, amount, fields, pda } from "./capsules/wire.js";
import { TOKEN_PROGRAM_ID } from "./capsules/token.js";
import { copyBytes, equalBytes } from "./capsules/vector-v1.js";

export const launchGuardProgram =
  "HVA8woqtGdvaDBy6ULphjnRfoWYCuLoKzQVdpKtjatBA";
export const launchGuardToken2022 =
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const associatedProgram = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const system = "11111111111111111111111111111111";
const nativeMint = "So11111111111111111111111111111111111111112";
const nativeMint2022 = "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP";
const seed = utf8ToBytes("qavvi-guard-v1");
const queueDomain = utf8ToBytes("qavvi-guard-queue-v1");
const stateTag = utf8ToBytes("QGUARD01");
const maxU64 = (1n << 64n) - 1n;
const maxTime = 253402300799;
const day = 86400;
const size = 24440;
const chunk = 800;
const byte = (...values) => Uint8Array.of(...values);

function check(ok, reason) {
  if (!ok) throw Error(reason);
}

function nonce(value) {
  return value === "0" ? 0n : amount(value);
}

function integer(value, low, high, name) {
  check(
    Number.isSafeInteger(value) &&
      !Object.is(value, -0) &&
      value >= low &&
      value <= high,
    "Invalid Launch Guard " + name + ".",
  );
  return value;
}

function slotWindow(slot, until) {
  integer(slot, 0, Number.MAX_SAFE_INTEGER, "slot");
  integer(until, slot, slot + 150, "expiry slot");
}

export function launchGuardAta(owner, mint, tokenProgram = TOKEN_PROGRAM_ID) {
  check(
    tokenProgram === TOKEN_PROGRAM_ID || tokenProgram === launchGuardToken2022,
    "Unsupported token program.",
  );
  return pda(
    [
      bs58.decode(address(owner)),
      bs58.decode(tokenProgram),
      bs58.decode(address(mint)),
    ],
    associatedProgram,
  );
}

function word(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), true);
  return out;
}

function meta(address, writable = false, signer = false) {
  return Object.freeze({ address, writable, signer });
}

function instruction(keys, ...parts) {
  return Object.freeze({
    program: launchGuardProgram,
    keys: Object.freeze(keys),
    data: concatBytes(...parts),
  });
}

// Each grow goes in a separate transaction. The second prepares the key.
// Measured VM costs exceed the standard per-instruction compute budget.
export function launchGuardComputeBudget(operation) {
  check(
    operation === "prepare" || operation === "queue",
    "Unknown Launch Guard operation.",
  );
  const data = new Uint8Array(5);
  data[0] = 2;
  new DataView(data.buffer).setUint32(
    1,
    operation === "prepare" ? 1_350_000 : 450_000,
    true,
  );
  return Object.freeze({
    program: "ComputeBudget111111111111111111111111111111",
    keys: Object.freeze([]),
    data,
  });
}

function plan(policy) {
  const terms = fields(policy, [
    "creator",
    "mint",
    "publicKey",
    "unlockAt",
    "noticeSeconds",
    "capAmount",
    ...(Object.hasOwn(policy, "tokenProgram") ? ["tokenProgram"] : []),
  ]);
  const creator = address(terms.creator);
  const mint = address(terms.mint);
  const tokenProgram = Object.hasOwn(terms, "tokenProgram")
    ? address(terms.tokenProgram)
    : TOKEN_PROGRAM_ID;
  check(
    mint !== nativeMint &&
      mint !== nativeMint2022 &&
      new Set([
        creator,
        mint,
        launchGuardProgram,
        TOKEN_PROGRAM_ID,
        launchGuardToken2022,
      ]).size === 5,
    "Expected distinct creator and non-native mint.",
  );
  const signer = ed25519.Point.fromBytes(bs58.decode(creator));
  check(
    !signer.isSmallOrder() && signer.isTorsionFree(),
    "Invalid creator signer.",
  );
  const publicKey = copyBytes(terms.publicKey, 1312);
  // Match the program's registration check on each packed t1 row.
  for (let row = 32; row < publicKey.length; row += 320) {
    let sampled = false;
    for (let i = row; i < row + 320; i += 5) {
      const t = publicKey[i] | ((publicKey[i + 1] & 3) << 8);
      if (t >= 32 && t <= 991) sampled = true;
    }
    check(sampled, "Invalid Launch Guard ML-DSA-44 key.");
  }
  const keyHash = sha256(publicKey);
  const { unlockAt, noticeSeconds, capAmount } = terms;
  integer(unlockAt, 1, maxTime, "unlock time");
  integer(noticeSeconds, day, 365 * day, "notice period");
  const schedule = concatBytes(
    word(unlockAt),
    word(noticeSeconds),
    word(amount(capAmount)),
  );
  const identity = [bs58.decode(creator), bs58.decode(mint), keyHash];
  const guard = pda([seed, ...identity, schedule], launchGuardProgram);
  const vault = launchGuardAta(guard, mint, tokenProgram);
  const destination = launchGuardAta(creator, mint, tokenProgram);
  const header = concatBytes(...identity, schedule);
  return {
    ...terms,
    tokenProgram,
    publicKey,
    keyHash,
    guard,
    vault,
    destination,
    header,
    schedule,
  };
}

export function deriveLaunchGuard(policy) {
  const { guard, vault, destination, keyHash } = plan(policy);
  return { guard, vault, destination, keyHash };
}

function editAccounts({ creator, guard }) {
  return [meta(creator, false, true), meta(guard, true)];
}

function writeChunks(p, opcode, bytes) {
  const result = [];
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    result.push(
      instruction(
        editAccounts(p),
        byte(opcode, offset & 255, offset >>> 8),
        bytes.subarray(offset, offset + chunk),
      ),
    );
  }
  return result;
}

// Keep each upload within one legacy packet. Each instruction is separate.
// Only create and fund the vault ATA after both grow operations have succeeded.
export function initializeLaunchGuard(policy) {
  const p = plan(policy);
  return [
    instruction(
      [
        meta(p.creator, true, true),
        meta(p.guard, true),
        meta(p.mint),
        meta(system),
      ],
      byte(0),
      p.keyHash,
      p.schedule,
    ),
    ...writeChunks(p, 1, p.publicKey),
    instruction(editAccounts(p), byte(2)),
    instruction(editAccounts(p), byte(2)),
  ];
}

function queuePlan(p, withdrawal) {
  const request = fields(withdrawal, [
    "nonce",
    "amount",
    "slot",
    "validUntilSlot",
  ]);
  slotWindow(request.slot, request.validUntilSlot);
  const sequence = nonce(request.nonce);
  check(sequence < maxU64, "Exhausted Launch Guard nonce.");
  const raw = amount(request.amount);
  check(raw <= BigInt(p.capAmount), "Withdrawal above cap.");
  const data = concatBytes(
    byte(4),
    word(sequence),
    word(raw),
    word(request.validUntilSlot),
  );
  const digest = sha256(
    concatBytes(
      queueDomain,
      bs58.decode(launchGuardProgram),
      bs58.decode(p.guard),
      p.header,
      data,
    ),
  );
  return { data, digest };
}

// Pure ML-DSA-44 over this 32-byte SHA-256 digest, empty context. The policy
// and withdrawal must come from trusted inputs, never the signature supplier.
export function launchGuardQueueDigest(policy, withdrawal) {
  return queuePlan(plan(policy), withdrawal).digest;
}

// Verify before emitting any signature fragments. The wallet must separately
// approve the writes and queue. A signature alone is not a queued withdrawal.
export function queueLaunchGuard(policy, withdrawal, signature) {
  const p = plan(policy);
  const { data, digest } = queuePlan(p, withdrawal);
  const bytes = copyBytes(signature, 2420);
  check(
    ml_dsa44.verify(bytes, digest, p.publicKey),
    "Invalid Launch Guard signature.",
  );
  return [
    ...writeChunks(p, 3, bytes),
    instruction([...editAccounts(p), meta(p.mint), meta(p.vault)], data),
  ];
}

// Execution uses the nonce AFTER queueing. Recipient and debit were fixed
// before this permissionless step, with no arbitrary account overrides.
export function executeLaunchGuard(policy, expectedNonce) {
  const p = plan(policy);
  return instruction(
    [
      meta(p.guard, true),
      meta(p.mint),
      meta(p.vault, true),
      meta(p.destination, true),
      meta(p.tokenProgram),
    ],
    byte(5),
    word(amount(expectedNonce)),
  );
}

function buyerCondition(p, condition) {
  const c = fields(condition, [
    "minLocked",
    "horizonSeconds",
    "slot",
    "validUntilSlot",
    "expectedNonce",
    "requireNoPending",
  ]);
  amount(c.minLocked);
  nonce(c.expectedNonce);
  integer(c.horizonSeconds, 1, p.noticeSeconds - 1, "buyer horizon");
  slotWindow(c.slot, c.validUntilSlot);
  check(
    typeof c.requireNoPending === "boolean",
    "Expected boolean pending rule.",
  );
  return c;
}

// Include this assertion and the purchase in the SAME transaction. This pins
// the mint and vault. It cannot identify a buy's origin or validate a swap.
export function assertLaunchGuard(policy, condition) {
  const p = plan(policy);
  const c = buyerCondition(p, condition);
  return instruction(
    [meta(p.guard), meta(p.mint), meta(p.vault)],
    byte(6),
    word(c.minLocked),
    word(c.horizonSeconds),
    word(c.validUntilSlot),
    word(c.expectedNonce),
    byte(Number(c.requireNoPending)),
  );
}

function account(record, expected, owner, length) {
  const a = fields(record, ["address", "owner", "executable", "data"]);
  check(
    a.address === expected && a.owner === owner && a.executable === false,
    "Wrong Launch Guard account or owner.",
  );
  if (Array.isArray(length)) {
    check(
      a.data instanceof Uint8Array &&
        a.data.length >= length[0] &&
        a.data.length <= length[1],
      "Invalid mint length.",
    );
    return copyBytes(a.data, a.data.length);
  }
  return copyBytes(a.data, length);
}

// Only fully grown accounts. The public key and schedule are pinned to the
// caller's policy. The verifier cache and signature scratch are opaque to JS.
function state(p, guard) {
  const data = account(guard, p.guard, launchGuardProgram, size);
  const view = new DataView(data.buffer);
  check(
    equalBytes(data.subarray(0, 8), stateTag) &&
      equalBytes(data.subarray(8, 128), p.header) &&
      equalBytes(data.subarray(160, 1472), p.publicKey) &&
      view.getUint32(3892, true) === 0,
    "Launch Guard account does not match policy.",
  );
  const sequence = view.getBigUint64(128, true);
  const pending = view.getBigUint64(136, true);
  const time = (offset) =>
    integer(Number(view.getBigUint64(offset, true)), 0, maxTime, "timestamp");
  const executeAfter = time(144);
  const nextAllowedAt = time(152);
  check(
    (pending === 0n) === (executeAfter === 0) &&
      pending <= BigInt(p.capAmount) &&
      (pending === 0n ||
        (executeAfter >= p.unlockAt && executeAfter >= nextAllowedAt)) &&
      (nextAllowedAt === 0 || nextAllowedAt >= p.unlockAt + day) &&
      (nextAllowedAt === 0
        ? sequence === (pending ? 1n : 0n)
        : sequence >= (pending ? 2n : 1n)),
    "Inconsistent Launch Guard withdrawal state.",
  );
  return Object.freeze({
    guard: p.guard,
    vault: p.vault,
    destination: p.destination,
    creator: p.creator,
    mint: p.mint,
    tokenProgram: p.tokenProgram,
    unlockAt: p.unlockAt,
    noticeSeconds: p.noticeSeconds,
    capAmount: p.capAmount,
    nonce: String(sequence),
    pendingAmount: String(pending),
    executeAfter,
    nextAllowedAt,
  });
}

export function decodeLaunchGuard(policy, guard) {
  return state(plan(policy), guard);
}

// A fixed pointer to the mint plus immutable metadata is the only supported
// extended mint layout. Reject transfer hooks, delegates and mutable settings.
function metadata(mint, addressBytes) {
  if (mint.length === 82) return;
  const valid = (ok) => check(ok, "Unsupported Token-2022 metadata.");
  valid(
    mint.length >= 318 &&
      mint.length !== 355 &&
      mint[165] === 1 &&
      mint.subarray(82, 165).every((v) => v === 0),
  );
  const view = new DataView(mint.buffer);
  let offset = 166;
  const seen = new Set();
  for (let n = 0; n < 2; n++) {
    valid(offset + 4 <= mint.length);
    const type = view.getUint16(offset, true);
    const len = view.getUint16(offset + 2, true);
    offset += 4;
    const end = offset + len;
    valid(
      !seen.has(type) &&
        end <= mint.length &&
        (type === 18 ? len === 64 : type === 19 && len >= 80 && len <= 4096),
    );
    seen.add(type);
    valid(
      mint.subarray(offset, offset + 32).every((v) => v === 0) &&
        equalBytes(mint.subarray(offset + 32, offset + 64), addressBytes),
    );
    offset += 64;
    if (type === 19) {
      const count = () => {
        valid(offset + 4 <= end);
        offset += 4;
        return view.getUint32(offset - 4, true);
      };
      const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const field = () => {
        const length = count();
        valid(offset + length <= end);
        offset += length;
        return utf8.decode(mint.subarray(offset - length, offset));
      };
      // TokenMetadata name, symbol, URI and extension key/value pairs.
      field();
      field();
      field();
      const extra = count();
      valid(extra <= 32);
      const keys = new Set();
      for (let i = 0; i < extra; i++) {
        const key = field();
        valid(!keys.has(key));
        keys.add(key);
        field();
      }
      valid(offset === end);
    }
  }
  // Token-2022 pads the otherwise ambiguous multisig length by two bytes.
  valid(
    offset === 355
      ? mint.length === 357 && view.getUint16(offset, true) === 0
      : offset === mint.length,
  );
}

function custody(p, snapshot) {
  const extended = p.tokenProgram === launchGuardToken2022;
  const mint = account(
    snapshot.mint,
    p.mint,
    p.tokenProgram,
    extended ? [82, 4334] : 82,
  );
  if (extended) metadata(mint, bs58.decode(p.mint));
  const info = new DataView(mint.buffer);
  const supply = info.getBigUint64(36, true);
  check(
    info.getUint32(0, true) === 0 &&
      info.getUint32(46, true) === 0 &&
      supply > 0n &&
      mint[44] <= 18 &&
      mint[45] === 1,
    "Unsupported Launch Guard mint.",
  );
  const vault = account(
    snapshot.vault,
    p.vault,
    p.tokenProgram,
    extended ? 170 : 165,
  );
  if (extended) {
    // Account type 2, exactly one zero-length ImmutableOwner extension.
    check(
      equalBytes(vault.subarray(165), byte(2, 7, 0, 0, 0)),
      "Missing immutable Token-2022 ownership.",
    );
  }
  const token = new DataView(vault.buffer);
  const balance = token.getBigUint64(64, true);
  check(
    equalBytes(vault.subarray(0, 32), bs58.decode(p.mint)) &&
      equalBytes(vault.subarray(32, 64), bs58.decode(p.guard)) &&
      token.getUint32(72, true) === 0 &&
      vault[108] === 1 &&
      token.getUint32(109, true) === 0 &&
      token.getBigUint64(121, true) === 0n &&
      token.getUint32(129, true) === 0 &&
      balance <= supply,
    "Invalid Launch Guard custody.",
  );
  return balance;
}

// Offline preflight, dependent on an authentic snapshot from the same bank.
// It cannot replace the program's execution-time check in the buy transaction.
export function inspectLaunchGuard(policy, condition, snapshot) {
  const p = plan(policy);
  const c = buyerCondition(p, condition);
  const snap = fields(snapshot, ["guard", "mint", "vault", "now", "slot"]);
  integer(snap.slot, c.slot, c.validUntilSlot, "snapshot slot");
  integer(snap.now, 1, maxTime - c.horizonSeconds, "snapshot time");
  const current = state(p, snap.guard);
  check(current.nonce === c.expectedNonce, "Launch Guard nonce changed.");
  const pending = BigInt(current.pendingAmount);
  check(!c.requireNoPending || !pending, "A withdrawal is pending.");
  const balance = custody(p, snap);
  check(pending <= balance, "Withdrawal exceeds Launch Guard balance.");
  const horizonEnd = snap.now + c.horizonSeconds;
  // Even an immediately queued future withdrawal must wait strictly longer.
  const locked = balance - (current.executeAfter <= horizonEnd ? pending : 0n);
  check(
    locked >= BigInt(c.minLocked),
    "Too few tokens locked through the requested horizon.",
  );
  return Object.freeze({
    ...current,
    balance: String(balance),
    locked: String(locked),
    horizonEnd,
    slot: snap.slot,
  });
}

// These inspectors accept uncompiled instruction objects. They cannot vouch
// for a wallet's outer signature, other instructions or bank acceptance.
function matchInstruction(candidate, expected) {
  const ix = fields(candidate, ["program", "keys", "data"]);
  check(
    ix.program === expected.program &&
      Array.isArray(ix.keys) &&
      ix.keys.length === expected.keys.length &&
      expected.keys.every((key, index) => {
        const actual = fields(ix.keys[index], [
          "address",
          "writable",
          "signer",
        ]);
        return (
          actual.address === key.address &&
          actual.signer === key.signer &&
          actual.writable === key.writable
        );
      }) &&
      equalBytes(copyBytes(ix.data, expected.data.length), expected.data),
    "Unexpected Launch Guard instruction.",
  );
}

export function verifyLaunchGuardAssertion(policy, condition, instruction) {
  matchInstruction(instruction, assertLaunchGuard(policy, condition));
  return true;
}

// Reassemble the canonical four writes. Rebuild each instruction from the
// trusted policy and verify the reconstructed ML-DSA signature locally.
export function verifyLaunchGuardQueue(policy, withdrawal, instructions) {
  check(
    Array.isArray(instructions) && instructions.length === 5,
    "Expected four staged writes and a queue.",
  );
  const writes = Array.from({ length: 4 }, (_, i) => {
    const ix = fields(instructions[i], ["program", "keys", "data"]);
    ix.data = copyBytes(ix.data, 3 + Math.min(chunk, 2420 - i * chunk));
    return ix;
  });
  const signature = concatBytes(...writes.map((ix) => ix.data.subarray(3)));
  const expected = queueLaunchGuard(policy, withdrawal, signature);
  writes.forEach((ix, i) => matchInstruction(ix, expected[i]));
  matchInstruction(instructions[4], expected[4]);
  return true;
}
