import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import {
  assertLaunchGuard,
  decodeLaunchGuard,
  deriveLaunchGuard,
  executeLaunchGuard,
  initializeLaunchGuard,
  inspectLaunchGuard,
  launchGuardProgram,
  launchGuardToken2022,
  launchGuardComputeBudget,
  launchGuardQueueDigest,
  queueLaunchGuard,
  verifyLaunchGuardAssertion,
  verifyLaunchGuardQueue,
} from "../src/launch-guard.mjs";

// Public disposable keys only. The reference PDA and ATAs below were computed
// separately using @solana/web3.js and @solana/spl-token.
const hash = (input) => createHash("sha256").update(input).digest();
const seed = (tag) => hash("Launch Guard fixture only " + tag);
const key = (tag) => bs58.encode(ed25519.getPublicKey(seed(tag)));
const creator = key("creator");
const mint = key("mint");
const guard = "3Uhj4Q7qP1RpCsYddgKmEAtvhpwaYWoWmjsYenR3TQjN";
const vault = "BtsNeXdN1cpVm3iZd7iJGuptDZu3EkzoW8MPbs2f3G1T";
const destination = "6iJ4xJqW5B33KVBUyfLJhGDv27UzFeqAYK7ukCmGvHpH";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const max = "18446744073709551615";
const now = 1_800_000_000;
const { publicKey, secretKey } = ml_dsa44.keygen(seed("project"));
const policy = {
  creator,
  mint,
  publicKey,
  unlockAt: now,
  noticeSeconds: 86400,
  capAmount: "10000000",
};
const request = {
  nonce: "0",
  amount: "1000000",
  slot: 1000,
  validUntilSlot: 1150,
};
const condition = {
  minLocked: "2000000",
  horizonSeconds: 3600,
  slot: 1000,
  validUntilSlot: 1150,
  expectedNonce: "0",
  requireNoPending: true,
};
const queueDigest = launchGuardQueueDigest(policy, request);
const signature = ml_dsa44.sign(queueDigest, secretKey, {
  extraEntropy: false,
});
secretKey.fill(0);

function uploads(parts, opcode) {
  let offset = 0;
  const chunks = [];
  for (const { program, keys, data } of parts) {
    assert.equal(program, launchGuardProgram);
    assert.deepEqual(keys, [
      { address: creator, signer: true, writable: false },
      { address: guard, signer: false, writable: true },
    ]);
    assert.equal(data[0], opcode);
    assert.equal(Buffer.from(data).readUInt16LE(1), offset);
    assert.ok(data.length > 3 && data.length <= 803);
    chunks.push(data.subarray(3));
    offset += data.length - 3;
  }
  return Buffer.concat(chunks);
}

test("derive canonical accounts, initialize with exact terms and stage a detached key in packet-sized writes", () => {
  assert.deepEqual(deriveLaunchGuard(policy), {
    guard,
    vault,
    destination,
    keyHash: Uint8Array.from(hash(publicKey)),
  });
  const input = { ...policy, publicKey: Buffer.from(publicKey) };
  const [init, a, b, grow, final] = initializeLaunchGuard(input);
  input.publicKey.fill(0);
  assert.deepEqual(
    init.keys.map((k) => k.address),
    [creator, guard, mint, "11111111111111111111111111111111"],
  );
  assert.deepEqual(
    init.keys.map((k) => [k.signer, k.writable]),
    [
      [true, true],
      [false, true],
      [false, false],
      [false, false],
    ],
  );
  const data = Buffer.from(init.data);
  assert.equal(data.length, 57);
  assert.equal(data[0], 0);
  assert.deepEqual(data.subarray(1, 33), hash(publicKey));
  assert.deepEqual(
    [33, 41, 49].map((i) => data.readBigUInt64LE(i)),
    [BigInt(now), 86400n, 10000000n],
  );
  assert.deepEqual(uploads([a, b], 1), Buffer.from(publicKey));
  assert.deepEqual(grow.keys, a.keys);
  assert.deepEqual(grow.data, Uint8Array.of(2));
  assert.deepEqual(final, grow);
});

test("queue binds the exact wallet, mint, PDA, policy, nonce, amount and expiry", () => {
  const sig = Buffer.from(signature);
  const instructions = queueLaunchGuard(policy, request, sig);
  sig.fill(0);
  assert.equal(instructions.length, 5);
  assert.deepEqual(
    uploads(instructions.slice(0, 4), 3),
    Buffer.from(signature),
  );
  const q = instructions[4];
  assert.deepEqual(
    q.keys.map((k) => k.address),
    [creator, guard, mint, vault],
  );
  assert.deepEqual(
    q.keys.map((k) => [k.signer, k.writable]),
    [
      [true, false],
      [false, true],
      [false, false],
      [false, false],
    ],
  );
  const data = Buffer.from(q.data);
  assert.equal(data.length, 25);
  assert.equal(data[0], 4);
  assert.deepEqual(
    [1, 9, 17].map((i) => data.readBigUInt64LE(i)),
    [0n, 1000000n, 1150n],
  );
  const reconstructed = hash(
    Buffer.concat([
      Buffer.from("qavvi-guard-queue-v1"),
      bs58.decode(launchGuardProgram),
      bs58.decode(guard),
      snapshot().guard.data.subarray(8, 128),
      data,
    ]),
  );
  assert.deepEqual(Buffer.from(queueDigest), reconstructed);
  assert.equal(
    reconstructed.toString("hex"),
    "4eabe9d53a4647d51f1b58c132f44e052c51038fac1ac500ea6e5bc54b95a745",
  );
  assert.equal(ml_dsa44.verify(signature, reconstructed, publicKey), true);
  for (const patch of [
    { creator: key("other") },
    { mint: key("other") },
    { unlockAt: now + 1 },
    { noticeSeconds: 86401 },
    { capAmount: "10000001" },
  ])
    assert.throws(
      () => queueLaunchGuard({ ...policy, ...patch }, request, signature),
      /signature/,
    );
  for (const patch of [
    { nonce: "1" },
    { amount: "999999" },
    { validUntilSlot: 1149 },
  ])
    assert.throws(
      () => queueLaunchGuard(policy, { ...request, ...patch }, signature),
      /signature/,
    );
  const changed = Uint8Array.from(signature);
  changed[45] ^= 1;
  assert.throws(() => queueLaunchGuard(policy, request, changed), /signature/);
  assert.throws(
    () => queueLaunchGuard(policy, request, changed.subarray(1)),
    /length/,
  );
});

test("execution names only the fixed creator ATA and requires a post-queue nonce", () => {
  const ix = executeLaunchGuard(policy, "1");
  assert.deepEqual(
    ix.keys.map((k) => k.address),
    [guard, mint, vault, destination, token],
  );
  assert.deepEqual(
    ix.keys.map((k) => k.writable),
    [true, false, true, true, false],
  );
  assert.equal(
    ix.keys.some((k) => k.signer),
    false,
  );
  assert.deepEqual(ix.data, Uint8Array.of(5, 1, 0, 0, 0, 0, 0, 0, 0));
  assert.throws(() => executeLaunchGuard(policy, "0"));
  assert.throws(() =>
    executeLaunchGuard({ ...policy, destination: key("other") }, "1"),
  );
});

test("assertion is read only and survives full-width amounts and nonces", () => {
  const ix = assertLaunchGuard(policy, {
    ...condition,
    minLocked: max,
    expectedNonce: max,
  });
  assert.deepEqual(
    ix.keys.map((k) => k.address),
    [guard, mint, vault],
  );
  assert.equal(
    ix.keys.some((k) => k.writable || k.signer),
    false,
  );
  const data = Buffer.from(ix.data);
  assert.equal(data.length, 34);
  assert.equal(data[0], 6);
  assert.deepEqual(
    [1, 9, 17, 25].map((i) => data.readBigUInt64LE(i)),
    [BigInt(max), 3600n, 1150n, BigInt(max)],
  );
  assert.equal(data[33], 1);
  assert.equal(
    assertLaunchGuard(policy, { ...condition, requireNoPending: false })
      .data[33],
    0,
  );
});

test("malformed or imprecise caller policy never becomes a signed payload", () => {
  for (const patch of [
    { mint: creator },
    { mint: "So11111111111111111111111111111111111111112" },
    { mint: "11" },
    { creator: guard },
    { creator: bs58.encode(Uint8Array.of(1, ...new Uint8Array(31))) },
    { publicKey: new Uint8Array(1312) },
    { publicKey: publicKey.subarray(1) },
    { noticeSeconds: 86399 },
    { noticeSeconds: 31536001 },
    { unlockAt: 0 },
    { unlockAt: 253402300800 },
    { capAmount: "00" },
    { capAmount: "09" },
    { capAmount: 1000000 },
    { capAmount: "18446744073709551616" },
    { program: launchGuardProgram },
    { withdrawalRecipient: key("other") },
  ])
    assert.throws(() => initializeLaunchGuard({ ...policy, ...patch }));
  for (const patch of [
    { nonce: max },
    { nonce: -1 },
    { amount: "0" },
    { amount: "10000001" },
    { amount: "1.0" },
    { slot: -1 },
    { validUntilSlot: 999 },
    { validUntilSlot: 1151 },
    { slot: NaN },
    { validUntilSlot: 1070.1 },
  ])
    assert.throws(() =>
      launchGuardQueueDigest(policy, { ...request, ...patch }),
    );
  for (const patch of [
    { minLocked: "0" },
    { horizonSeconds: 0 },
    { horizonSeconds: 86400 },
    { expectedNonce: "01" },
    { validUntilSlot: 1151 },
    { slot: -0 },
    { requireNoPending: "false" },
    { requireNoPending: 1 },
    { amount: "0" },
  ])
    assert.throws(() => assertLaunchGuard(policy, { ...condition, ...patch }));
  const accessor = { ...condition };
  Object.defineProperty(accessor, "horizonSeconds", {
    get() {
      throw Error("read accessor");
    },
  });
  assert.throws(() => assertLaunchGuard(policy, accessor), /fields/);
});

// Independent raw layouts for decoded bank responses. Account envelopes have
// fixed addresses, owners and sizes. No network calls or broadcast paths.
function snapshot() {
  const account = (address, owner, length) => ({
    address,
    owner,
    executable: false,
    data: Buffer.alloc(length),
  });
  const s = {
    guard: account(guard, launchGuardProgram, 24440),
    mint: account(mint, token, 82),
    vault: account(vault, token, 165),
    now,
    slot: 1150,
  };
  const header = s.guard.data;
  header.write("QGUARD01");
  header.set(bs58.decode(creator), 8);
  header.set(bs58.decode(mint), 40);
  header.set(hash(publicKey), 72);
  header.writeBigUInt64LE(BigInt(now), 104);
  header.writeBigUInt64LE(86400n, 112);
  header.writeBigUInt64LE(10000000n, 120);
  header.set(publicKey, 160);
  s.mint.data.writeBigUInt64LE(100000000000n, 36);
  s.mint.data[44] = 6;
  s.mint.data[45] = 1;
  s.vault.data.set(bs58.decode(mint));
  s.vault.data.set(bs58.decode(guard), 32);
  s.vault.data.writeBigUInt64LE(2000000n, 64);
  s.vault.data[108] = 1;
  return s;
}

test("inspection decodes a supplied bank and rejects a stale snapshot or a changed policy", () => {
  const s = snapshot();
  const result = inspectLaunchGuard(policy, condition, s);
  assert.equal(result.balance, "2000000");
  assert.equal(result.locked, result.balance);
  assert.equal(result.horizonEnd, now + 3600);
  assert.equal(result.slot, 1150);
  assert.equal(result.nonce, "0");
  assert.equal(result.pendingAmount, "0");
  assert.equal(result.destination, destination);
  for (const slot of [999, 1151])
    assert.throws(
      () => inspectLaunchGuard(policy, condition, { ...s, slot }),
      /slot/,
    );
  assert.throws(
    () => inspectLaunchGuard({ ...policy, capAmount: "1" }, condition, s),
    /policy|account/,
  );
  assert.throws(
    () => inspectLaunchGuard(policy, { ...condition, expectedNonce: "1" }, s),
    /nonce/,
  );
  assert.throws(
    () => inspectLaunchGuard(policy, { ...condition, minLocked: "2000001" }, s),
    /locked/,
  );
  s.mint.data.writeBigUInt64LE(BigInt(max), 36);
  s.vault.data.writeBigUInt64LE(BigInt(max), 64);
  assert.equal(
    inspectLaunchGuard(policy, { ...condition, minLocked: max }, s).locked,
    max,
  );
});

test("pending withdrawals consume the exact horizon endpoint, including already due withdrawals", () => {
  const s = snapshot();
  const data = s.guard.data;
  data.writeBigUInt64LE(1n, 128);
  data.writeBigUInt64LE(1000000n, 136);
  data.writeBigUInt64LE(BigInt(now + 3601), 144);
  const c = { ...condition, expectedNonce: "1", requireNoPending: false };
  assert.throws(() => inspectLaunchGuard(policy, condition, s), /nonce/);
  assert.throws(
    () => inspectLaunchGuard(policy, { ...c, requireNoPending: true }, s),
    /pending/,
  );
  assert.equal(inspectLaunchGuard(policy, c, s).locked, "2000000");
  for (const distance of [3600, 3599, 0]) {
    data.writeBigUInt64LE(BigInt(now + distance), 144);
    assert.throws(() => inspectLaunchGuard(policy, c, s), /locked/);
    assert.equal(
      inspectLaunchGuard(policy, { ...c, minLocked: "1000000" }, s).locked,
      "1000000",
    );
  }
  data.writeBigUInt64LE(2000001n, 136);
  assert.throws(() => inspectLaunchGuard(policy, c, s), /balance/);
  data.fill(0, 136, 152);
  data.writeBigUInt64LE(BigInt(now + 86400), 152);
  s.vault.data.writeBigUInt64LE(1000000n, 64);
  const after = inspectLaunchGuard(
    policy,
    { ...c, minLocked: "1000000", requireNoPending: true },
    s,
  );
  assert.equal(after.nextAllowedAt, now + 86400);
  assert.equal(after.pendingAmount, "0");
  assert.equal(after.locked, "1000000");
});

test("rejects wrong identities, forged terms, unsupported mints and unsafe custody", () => {
  for (const name of ["guard", "mint", "vault"]) {
    for (const patch of [
      { owner: key("other") },
      { address: key("other") },
      { executable: true },
      { data: new Uint8Array(1) },
    ]) {
      const s = snapshot();
      Object.assign(s[name], patch);
      assert.throws(() => inspectLaunchGuard(policy, condition, s));
    }
  }
  for (const [name, offsets] of [
    [
      "guard",
      [0, 8, 40, 72, 104, 112, 120, 128, 136, 144, 152, 160, 1471, 3892],
    ],
    ["mint", [0, 45, 46]],
    ["vault", [0, 32, 72, 108, 109, 121, 129]],
  ])
    for (const offset of offsets) {
      const s = snapshot();
      s[name].data[offset] ^= 1;
      assert.throws(
        () => inspectLaunchGuard(policy, condition, s),
        undefined,
        name + " at " + offset,
      );
    }
  const s = snapshot();
  s.mint.data[44] = 19;
  assert.throws(() => inspectLaunchGuard(policy, condition, s), /mint/);
  s.mint.data[44] = 6;
  s.mint.data.writeBigUInt64LE(1n, 36);
  assert.throws(() => inspectLaunchGuard(policy, condition, s), /custody/);
  for (const n of [3960, 14200]) {
    const guard = { ...s.guard, data: s.guard.data.subarray(0, n) };
    assert.throws(() => decodeLaunchGuard(policy, guard), /length/);
  }
});

test("reassembles uncompiled withdrawals and rejects modified writes, instructions, permissions or accounts", () => {
  const staged = queueLaunchGuard(policy, request, signature);
  const check = (ixs) => verifyLaunchGuardQueue(policy, request, ixs);
  assert.equal(check(staged), true);
  assert.throws(() => check([...staged, staged[0]]));
  assert.throws(() => check(staged.slice(1)));
  assert.throws(() => check([staged[1], staged[0], ...staged.slice(2)]));
  for (const change of [
    (ixs) => {
      ixs[0].data[2] = 1;
    },
    (ixs) => {
      ixs[1].data[0] = 1;
    },
    (ixs) => {
      ixs[1].data[120] ^= 1;
    },
    (ixs) => {
      ixs[2].program = token;
    },
    (ixs) => {
      ixs[3].keys[0].signer = false;
    },
    (ixs) => {
      ixs[4].keys[3].address = destination;
    },
    (ixs) => {
      ixs[4].data[9] ^= 1;
    },
    (ixs) => {
      ixs[4].data = ixs[4].data.slice(0, -1);
    },
  ]) {
    const copy = structuredClone(staged);
    change(copy);
    assert.throws(() => check(copy));
  }
});

test("assertion verification rejects redirected and weakened preconditions", () => {
  const ix = assertLaunchGuard(policy, condition);
  const check = (ix) => verifyLaunchGuardAssertion(policy, condition, ix);
  assert.equal(check(ix), true);
  for (const patch of [
    { minLocked: "1" },
    { requireNoPending: false },
    { expectedNonce: "42" },
    { horizonSeconds: 1 },
    { validUntilSlot: 1030 },
  ]) {
    assert.throws(() =>
      check(assertLaunchGuard(policy, { ...condition, ...patch })),
    );
  }
  for (const i of [0, 1, 2]) {
    const copy = structuredClone(ix);
    copy.keys[i].address = destination;
    assert.throws(() => check(copy));
  }
  assert.throws(() => check({ ...ix, program: token }));
  assert.throws(() => check({ ...ix, keys: new Array(3) }));
});

test("prepare and queue request the measured VM compute budgets", () => {
  for (const [stage, units] of [
    ["prepare", 1350000],
    ["queue", 450000],
  ]) {
    const ix = launchGuardComputeBudget(stage);
    assert.equal(ix.program, "ComputeBudget111111111111111111111111111111");
    assert.deepEqual(ix.keys, []);
    assert.equal(ix.data.length, 5);
    assert.equal(ix.data[0], 2);
    assert.equal(Buffer.from(ix.data).readUInt32LE(1), units);
  }
  assert.throws(() => launchGuardComputeBudget("unknown"));
});

const token22 = { ...policy, tokenProgram: launchGuardToken2022 };
function snapshot22() {
  const s = snapshot();
  s.vault.address = deriveLaunchGuard(token22).vault;
  s.vault.owner = s.mint.owner = launchGuardToken2022;
  s.vault.data = Buffer.concat([s.vault.data, Buffer.from([2, 7, 0, 0, 0])]);
  return s;
}
function metadata22({ name = "Qavvi", extras = [], reverse = false } = {}) {
  const s = snapshot22();
  const u32 = (n) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const string = (v) =>
    Buffer.concat([u32(Buffer.byteLength(v)), Buffer.from(v)]);
  const mintRef = Buffer.concat([Buffer.alloc(32), bs58.decode(mint)]);
  const ext = (tag, value) =>
    Buffer.concat([u32(tag + 65536 * value.length), value]);
  const fields = [
    ext(18, mintRef),
    ext(
      19,
      Buffer.concat([
        mintRef,
        string(name),
        string("Q"),
        string(""),
        u32(extras.length),
        ...extras.flat().map(string),
      ]),
    ),
  ];
  if (reverse) fields.reverse();
  let data = Buffer.concat([
    s.mint.data,
    Buffer.alloc(83),
    Buffer.of(1),
    ...fields,
  ]);
  if (data.length === 355) data = Buffer.concat([data, Buffer.alloc(2)]);
  s.mint.data = data;
  return s;
}

test("Token-2022 accepts plain or immutable self-described mints and immutable ATAs", () => {
  const inspect = (s) => inspectLaunchGuard(token22, condition, s);
  for (const s of [
    snapshot22(),
    metadata22(),
    metadata22({
      reverse: true,
      extras: [
        ["color", "green"],
        ["icon", "🌿"],
      ],
    }),
    metadata22({ name: "x".repeat(4015) }),
  ]) {
    assert.equal(inspect(s).balance, "2000000");
    assert.throws(() => inspectLaunchGuard(policy, condition, s));
  }
  const padded = metadata22({ name: "x".repeat(36) });
  assert.equal(padded.mint.data.length, 357);
  assert.equal(inspect(padded).locked, "2000000");
  padded.mint.data[356] = 1;
  assert.throws(() => inspect(padded));
  padded.mint.data = padded.mint.data.subarray(0, 355);
  assert.throws(() => inspect(padded));
});

test("Token-2022 rejects malformed metadata, transfer extensions and mutable ownership", () => {
  const inspect = (s) => inspectLaunchGuard(token22, condition, s);
  for (const options of [
    {
      extras: [
        ["a", "v"],
        ["a", "w"],
      ],
    },
    { extras: Array.from({ length: 33 }, (_, i) => [String(i), ""]) },
    { name: "a".repeat(4016) },
  ])
    assert.throws(() => inspect(metadata22(options)));
  for (const offset of [
    82, 164, 165, 166, 168, 170, 202, 234, 236, 238, 270, 302, 315, 320,
  ]) {
    const s = metadata22();
    s.mint.data[offset] ^= 255;
    assert.throws(() => inspect(s), undefined, "mutated mint byte " + offset);
  }
  const malformed = metadata22();
  malformed.mint.data[306] = 255;
  assert.throws(() => inspect(malformed));
  const extra = metadata22();
  extra.mint.data = Buffer.concat([
    extra.mint.data,
    Buffer.from([14, 0, 0, 0]),
  ]);
  assert.throws(() => inspect(extra));
  for (const offset of [165, 166, 167, 168, 169]) {
    const s = snapshot22();
    s.vault.data[offset] ^= 1;
    assert.throws(() => inspect(s));
  }
  for (const mint of [
    "So11111111111111111111111111111111111111112",
    "9pan9bMn5HatX4EJdBwg9VgCa7Uz5HL8N1m5D3NdXejP",
  ])
    assert.throws(() => deriveLaunchGuard({ ...token22, mint }));
  assert.throws(() =>
    deriveLaunchGuard({ ...token22, tokenProgram: key("other") }),
  );
});
