import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import bs58 from "bs58";
import { buildFundingMessage } from "../src/capsules/vault-funding.js";
import { registrationMessage } from "../src/capsules/vault-instructions.js";

// Independent of the SDK's address helpers, constants and encoder.
const programId = "DZe5ANXBu7nsma8pa6HJjToKsGoMYVdmtkqJq4dXdHar";
const system = "11111111111111111111111111111111";
const token = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const associated = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const wsol = "So11111111111111111111111111111111111111112";
const usdc = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const sample = JSON.parse(
  readFileSync(new URL("./fixtures/vault-swap.json", import.meta.url)),
);

function request() {
  const { publicKey, secretKey } = ml_dsa44.keygen();
  secretKey.fill(0);
  return {
    programId,
    publicKey,
    feePayer: bs58.encode(ed25519.getPublicKey(randomBytes(32))),
    recentBlockhash: bs58.encode(randomBytes(32)),
    amountIn: "500000",
  };
}

function derive(program, ...seeds) {
  for (let bump = 255; bump >= 0; bump--) {
    const bytes = createHash("sha256")
      .update(Buffer.concat(seeds))
      .update(Buffer.of(bump))
      .update(bs58.decode(program))
      .update("ProgramDerivedAddress")
      .digest();
    try {
      ed25519.Point.fromBytes(bytes, true);
    } catch {
      return bs58.encode(bytes);
    }
  }
  assert.fail("No PDA found");
}

const ata = (owner, mint) =>
  derive(associated, ...[owner, token, mint].map((a) => bs58.decode(a)));

test("registration atomically prepares the two empty vault token accounts needed for retirement", () => {
  const options = request();
  const payer = options.feePayer;
  const vault = derive(
    programId,
    Buffer.from("qavvi-vault-v1"),
    createHash("sha256").update(options.publicKey).digest(),
  );
  const wire = Buffer.from(registrationMessage(options));
  assert.deepEqual([...wire.subarray(0, 4)], [129, 1, 0, 6]);
  assert.equal(wire[40], 5);
  assert.equal(wire[41], 10);
  const keys = Array.from({ length: wire[41] }, (_, i) =>
    bs58.encode(wire.subarray(42 + 32 * i, 74 + 32 * i)),
  );
  assert.deepEqual(keys.slice(0, 4), [
    payer,
    vault,
    ata(vault, wsol),
    ata(vault, usdc),
  ]);
  const start = 42 + keys.length * 32 + 8;
  let cursor = start + 5 * 4;
  const decoded = Array.from({ length: 5 }, (_, i) => {
    const offset = start + i * 4;
    const accounts = Array.from(
      wire.subarray(cursor, cursor + wire[offset + 1]),
      (j) => keys[j],
    );
    cursor += accounts.length;
    const size = wire.readUInt16LE(offset + 2);
    const data = wire.subarray(cursor, cursor + size);
    cursor += size;
    return [keys[wire[offset]], accounts, data];
  });
  assert.equal(cursor, wire.length);
  assert.deepEqual(decoded, [
    [
      programId,
      [payer, vault, system],
      Buffer.concat([Buffer.of(0), options.publicKey]),
    ],
    [programId, [vault], Buffer.of(3)],
    [programId, [vault], Buffer.of(3)],
    ...[wsol, usdc].map((mint) => [
      associated,
      [payer, ata(vault, mint), vault, mint, system, token],
      Buffer.of(1),
    ]),
  ]);
});

test("funding creates only the two payer ATAs and wraps 500000 lamports in the existing vault WSOL account", () => {
  const options = request();
  const payer = options.feePayer;
  const vault = derive(
    programId,
    Buffer.from("qavvi-vault-v1"),
    createHash("sha256").update(options.publicKey).digest(),
  );
  const message = buildFundingMessage(options);
  assert.ok(message instanceof Uint8Array);
  assert.deepEqual(message, buildFundingMessage(options));
  const wire = Buffer.from(message);
  assert.equal(wire.length, 384);
  assert.deepEqual([...wire.subarray(0, 4)], [129, 1, 0, 5]);
  assert.equal(wire.readUInt32LE(4), 12);
  assert.equal(bs58.encode(wire.subarray(8, 40)), options.recentBlockhash);
  const n = wire[40];
  const count = wire[41];
  assert.equal(n, 4);
  assert.equal(count, 9);
  let cursor = 42;
  function take(size) {
    assert.ok(cursor + size <= wire.length);
    cursor += size;
    return wire.subarray(cursor - size, cursor);
  }
  const keys = Array.from({ length: count }, () => bs58.encode(take(32)));
  assert.equal(new Set(keys).size, count);
  assert.ok(!keys.includes(vault));
  assert.ok(!keys.includes(ata(vault, usdc)));
  const created = [wsol, usdc];
  assert.deepEqual(keys.slice(0, count - wire[3]), [
    payer,
    ata(vault, wsol),
    ...created.map((mint) => ata(payer, mint)),
  ]);
  assert.deepEqual(
    new Set(keys.slice(count - wire[3])),
    new Set([wsol, usdc, system, token, associated]),
  );
  assert.equal(take(4).readUInt32LE(), 400_000);
  assert.equal(take(4).readUInt32LE(), 64 * 1024 * 1024);
  const headers = Array.from({ length: n }, () => take(4));
  const actions = headers.map((h) => ({
    program: keys[h[0]],
    accounts: Array.from(take(h[1]), (i) => keys[i]),
    data: take(h.readUInt16LE(2)),
  }));
  assert.equal(cursor, wire.length);
  for (const [i, mint] of created.entries()) {
    assert.deepEqual(actions[i], {
      program: associated,
      accounts: [payer, ata(payer, mint), payer, mint, system, token],
      data: Buffer.of(1),
    });
  }
  const transfer = actions[2];
  assert.equal(transfer.program, system);
  assert.deepEqual(transfer.accounts, [payer, ata(vault, wsol)]);
  assert.equal(transfer.data.length, 12);
  assert.equal(transfer.data.readUInt32LE(0), 2);
  assert.equal(transfer.data.readBigUInt64LE(4), 500000n);
  assert.deepEqual(actions[3], {
    program: token,
    accounts: [ata(vault, wsol)],
    data: Buffer.of(17),
  });
});

test("funding rejects public fixtures, malformed identities, ambiguous terms and any overrides", () => {
  const options = request();
  const damaged = options.publicKey.slice();
  damaged.fill(0, 32, 352);
  for (const patch of [
    { programId: sample.programId },
    { programId: options.feePayer },
    { feePayer: programId },
    { feePayer: system },
    { feePayer: bs58.encode(Buffer.from([1, ...new Uint8Array(31)])) },
    { feePayer: sample.accounts[0] },
    { recentBlockhash: system },
    { recentBlockhash: "invalid" },
    { publicKey: Buffer.from(sample.publicKey, "base64") },
    { publicKey: options.publicKey.slice(1) },
    { publicKey: new Uint8Array(1312) },
    { publicKey: new Uint8Array(1312).fill(32) },
    { publicKey: damaged },
    { publicKey: sample.publicKey },
    ...["0", "499999", "500001", "0500000", "0.0005", 500000, 500000n].map(
      (amountIn) => ({ amountIn }),
    ),
    { recipient: options.feePayer },
    { signer: () => {} },
    { priorityFee: 1 },
    { program: token },
    { instructions: [] },
    { [Symbol("extras")]: true },
  ]) {
    assert.throws(() => buildFundingMessage({ ...options, ...patch }));
  }
  assert.throws(() =>
    buildFundingMessage({
      ...options,
      get feePayer() {
        return options.feePayer;
      },
    }),
  );
  assert.throws(() => buildFundingMessage(Object.create(options)));
});
