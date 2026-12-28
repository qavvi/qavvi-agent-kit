import test from "node:test";
import assert from "node:assert/strict";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  inspectPQ402Wire,
  inspectUnsignedPQ402Wire,
} from "../src/capsules/pq402-wire.js";

// Fixed synthetic messages and digests from @pq402xyz/sdk 0.9.1's
// buildBridgeTransaction and inspectBridgeTransaction. No SDK or RPC needed.
const sol = Buffer.from(
  "AQADBYqI4910CfGV/VLbLTy6XXLKZwm/HZQSG/N0iAG0D29cgTl3Dqh9F19Wo1Rmw0x+zMuNipG0" +
    "7jeiXfYPW4/Js5QAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVKU1qZKSEGTSTocWDa" +
    "OHx8NbXdvJK7geQfqEBBBUSNAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAFBQUFBQUF" +
    "BQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQQEAAUCoIYBAAQACQMQJwAAAAAAAAICAAEMAgAAABEn" +
    "AAAAAAAAAwBGcHE0MDI6YWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFk" +
    "YWRhZGFkYWRhZGFkYWRhZGFkYWRhZA==",
  "base64",
);
const usdc = Buffer.from(
  "AQAFCoqI4910CfGV/VLbLTy6XXLKZwm/HZQSG/N0iAG0D29cK8kCOGhpAsJh82TGFPHsq0/z4F9Y" +
    "GhwIBT/HU9NN52yMROnTi0H5KqQzBEA7ECRFt9yPict9kQwtNUtP/np+E7e7hPX+M94VpB5bCOvS" +
    "Glrx+G5G9lNFPocPMEelHtDgA6inlvm8Cx6PU6jjvgdQqFK3KeS4gmdCI3nW2IVDHujG+nrzvtut" +
    "Oj1l82qryXQxsbvkwtL24OR8pgIDRS9dYQbd9uHXZaGT2cvhRs7reawctIXtX1s3kTqM9YV+/wCp" +
    "BUpTWpkpIQZNJOhxYNo4fHw1td28kruB5B+oQEEFRI0DBkZv5SEXMv/srbpyw5vnvIzlu8X3Emss" +
    "Q5s6QAAAAAYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBgYGBQUFBQUFBQUFBQUFBQUFBQUF" +
    "BQUFBQUFBQUFBQUFBQUGCAAFAqCGAQAIAAkDEScAAAAAAAAGBQEFAgAJCgxZGwAAAAAAAAYGBAEF" +
    "AwAKDNAHAAAAAAAABgYEAQUEAAoM6AMAAAAAAAAGBwBGcHE0MDI6YWRhZGFkYWRhZGFkYWRhZGFk" +
    "YWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZA==",
  "base64",
);
const splitSol = Buffer.from(
  "AQADBoqI4910CfGV/VLbLTy6XXLKZwm/HZQSG/N0iAG0D29cgTl3Dqh9F19Wo1Rmw0x+zMuNipG0" +
    "7jeiXfYPW4/Js5TtSSjGKNHCxurpAziQWZVhKVknOlxj+TY2wUYUrIc30QAAAAAAAAAAAAAAAAAA" +
    "AAAAAAAAAAAAAAAAAAAAAAAABUpTWpkpIQZNJOhxYNo4fHw1td28kruB5B+oQEEFRI0DBkZv5SEX" +
    "Mv/srbpyw5vnvIzlu8X3EmssQ5s6QAAAAAUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUF" +
    "BQUABQKghgEABQAJAwAAAAAAAAAAAwIAAQwCAAAAWRsAAAAAAAADAgACDAIAAAC4CwAAAAAAAAQA" +
    "RnBxNDAyOmFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFkYWRhZGFk" +
    "YWRhZGFkYWRhZGFkYWQ=",
  "base64",
);

const bytes = (n) => Buffer.alloc(32, n);
const key = (n) => bs58.encode(ed25519.getPublicKey(bytes(n)));
const terms = {
  payer: key(1),
  payTo: key(2),
  asset: "SOL",
  amount: "10001",
  recentBlockhash: bs58.encode(bytes(5)),
  authorizationHash: "ad".repeat(32),
};
const splitTerms = {
  ...terms,
  asset: "USDC",
  reference: bs58.encode(bytes(6)),
  computeUnitPrice: 10_001n,
  splits: [
    { payTo: key(2), amount: "7001", bps: 7000 },
    { payTo: key(3), amount: "2000", bps: 2000 },
    { payTo: key(4), amount: "1000", bps: 1000 },
  ],
};

function sign(message) {
  const signature = ed25519.sign(message, bytes(1));
  return Buffer.concat([Buffer.of(1), signature, message]);
}

test("PQ402 signed SOL matches all SDK digests and the exact payment", () => {
  const wire = sign(sol);
  const saved = Buffer.from(wire);
  const { payer, payTo, recentBlockhash, authorizationHash } = terms;
  const result = inspectPQ402Wire(wire, terms);
  assert.deepEqual(result, {
    payer,
    recentBlockhash,
    authorizationHash,
    signature: bs58.encode(wire.subarray(1, 65)),
    instructions: [
      { type: "compute-unit-limit", units: 100_000 },
      { type: "compute-unit-price", microLamports: "10000" },
      {
        type: "transfer",
        asset: "SOL",
        authority: payer,
        source: payer,
        destination: payTo,
        amount: "10001",
      },
      { type: "memo", authorizationHash },
    ],
    priorityFeeLamports: "1000",
    transactionDigest:
      "89be9e1e41f658903d2f4cb80660bfd6dd87e4eee69d3000cb79c3f297a1f49f",
    transactionBlake3:
      "03b4212fc09005fde0828b68ad1b8479be7ee4b75bedab6e85b429288cd07a33",
    messageSha256:
      "d8d14913891915e5a59db4bc425502807770438bf1e2df06f0216edd084c440d",
    messageBlake3:
      "6826c8841e748b8d43fbc5d0f40065729787478118a146328bb0a6d1a7bd835d",
  });
  assert.deepEqual(wire, saved);
  assert.ok(Object.isFrozen(result.instructions[2]));
});

test("PQ402 split USDC pins ATAs, seller rounding, reference and priority fee", () => {
  const result = inspectPQ402Wire(sign(usdc), splitTerms);
  assert.equal(
    result.transactionDigest,
    "d9a700c649a7d236ca48e5c0bc9bdc56a26e48b42f46130410bdec20626c78d5",
  );
  assert.equal(result.priorityFeeLamports, "1001");
  const transfers = result.instructions.slice(2, -1);
  assert.deepEqual(
    transfers.map((t) => t.destination),
    [
      "ASZ2TDDNJG2n42TxAezqNNzwWipykHrENDKMCoLKgzup",
      "DNDTCnZkNk358qDFZd9unHtnrc73SsXcpVWtwJJMrR4B",
      "FHPASu6WrzXmbm5NbAQy9BxwX5naUHKn5z8ycurGoSX",
    ],
  );
  assert.deepEqual(
    transfers.map((t) => t.amount),
    ["7001", "2000", "1000"],
  );
  assert.deepEqual(
    transfers.map((t) => t.reference),
    [splitTerms.reference, undefined, undefined],
  );
  for (const transfer of transfers) {
    assert.equal(
      transfer.source,
      "3wvJdyFnGvaMWpbq93NU91SggiVRveULUXL6iX5VZDGP",
    );
    assert.equal(transfer.authority, terms.payer);
    assert.equal(transfer.asset, "USDC");
  }
});

test("PQ402 split SOL permits an explicit zero price and exact u64 amounts", () => {
  const expected = {
    ...terms,
    amount: 10001n,
    computeUnitPrice: 0n,
    splits: [
      { payTo: terms.payTo, amount: 7001n },
      { payTo: key(3), amount: "3000" },
    ],
  };
  const wire = sign(splitSol);
  assert.equal(inspectPQ402Wire(wire, expected).priorityFeeLamports, "0");
  assert.throws(() =>
    inspectPQ402Wire(wire, { ...expected, computeUnitPrice: undefined }),
  );
  const max = 0xffff_ffff_ffff_ffffn;
  const large = Buffer.from(sol);
  large.writeBigUInt64LE(max, 226);
  const result = inspectPQ402Wire(sign(large), { ...terms, amount: max });
  assert.equal(result.instructions[2].amount, String(max));
});

test("PQ402 drafts share the transaction digest only, never signed status", () => {
  const placeholder = "0".repeat(64);
  const draft = Buffer.from(sol).fill(0x30, sol.length - 64);
  const unsigned = Buffer.concat([Buffer.of(1), Buffer.alloc(64), draft]);
  const before = { ...terms, authorizationHash: placeholder };
  const review = inspectUnsignedPQ402Wire(unsigned, before);
  const signed = inspectPQ402Wire(sign(sol), terms);
  assert.equal(review.transactionDigest, signed.transactionDigest);
  assert.equal(review.transactionBlake3, signed.transactionBlake3);
  assert.notEqual(review.messageSha256, signed.messageSha256);
  assert.notEqual(review.messageBlake3, signed.messageBlake3);
  assert.equal(Object.hasOwn(review, "signature"), false);
  assert.throws(() => inspectPQ402Wire(sign(draft), before));
  assert.throws(() => inspectUnsignedPQ402Wire(sign(sol), terms));
  sol.copy(unsigned, 65);
  assert.equal(
    inspectUnsignedPQ402Wire(unsigned, terms).messageSha256,
    signed.messageSha256,
  );
  assert.throws(() => inspectPQ402Wire(unsigned, terms));
});

test("PQ402 refuses invalid signatures and ambiguous envelopes", () => {
  const wire = sign(sol);
  for (const index of [0, 1, 64]) {
    const copy = Buffer.from(wire);
    copy[index] ^= 1;
    assert.throws(() => inspectPQ402Wire(copy, terms));
  }
  for (const input of [
    wire.subarray(0, 60),
    Buffer.alloc(1233),
    [...wire],
    Buffer.concat([Buffer.of(0x81, 0), wire.subarray(1)]),
    new Uint8Array(new SharedArrayBuffer(wire.length)),
  ])
    assert.throws(() => inspectPQ402Wire(input, terms));
});

test("PQ402 checks every instruction, static account and header with a valid signature", () => {
  // Re-sign after changing the message so these fail on contents alone.
  function rejectChanges(message, expected, offsets) {
    for (const index of offsets) {
      const copy = Buffer.from(message);
      copy[index] ^= 1;
      const signed = sign(copy);
      assert.throws(
        () => inspectPQ402Wire(signed, expected),
        /Unexpected PQ402/,
        `${expected.asset} message byte ${index}`,
      );
    }
  }
  // SOL header, static keys, blockhash.
  rejectChanges(sol, terms, [0, 1, 2, 3, 4, 36, 68, 100, 132, 164]);
  // Instruction count and both compute budget instructions.
  rejectChanges(sol, terms, [196, 197, 200, 201, 205, 208, 209]);
  // System transfer followed by the memo.
  rejectChanges(sol, terms, [217, 219, 220, 221, 222, 226]);
  rejectChanges(sol, terms, [234, 235, 236, 237, 243]);
  // USDC source, destination, mint, token program and reference.
  rejectChanges(usdc, splitTerms, [36, 68, 164, 196, 292]);
  // TransferChecked accounts, opcode, amounts and decimals, including splits.
  rejectChanges(usdc, splitTerms, [379, 380, 381, 382, 383, 385, 386, 394]);
  rejectChanges(usdc, splitTerms, [399, 403, 416, 420]);
  const reorder = Buffer.concat([
    sol.subarray(0, 197),
    sol.subarray(205, 217),
    sol.subarray(197, 205),
    sol.subarray(217),
  ]);
  for (const changed of [
    reorder,
    sol.subarray(0, -1),
    Buffer.concat([sol, Buffer.of(0)]),
  ])
    assert.throws(() => inspectPQ402Wire(sign(changed), terms));
});

test("PQ402 refuses inconsistent terms even for a valid transaction", () => {
  const [seller, second, third] = splitTerms.splits;
  const wire = sign(usdc);
  for (const change of [
    { asset: "USDT" },
    { amount: "010001" },
    { amount: 10001 },
    { amount: 1n << 64n },
    { payer: key(3) },
    { payTo: key(3) },
    { reference: undefined },
    { reference: key(2) },
    { recentBlockhash: key(1) },
    { computeUnitPrice: "10002" },
    { computeUnitPrice: -1n },
    { authorizationHash: "ab".repeat(32) },
    { authorizationHash: "AD".repeat(32) },
    { splits: [seller] },
    { splits: [seller, second, second] },
    { splits: [seller, second, third, third] },
    { splits: [seller, third, second] },
    { splits: [seller, second, { ...third, amount: "0" }] },
    { splits: [seller, { ...second, bps: 1999 }, { ...third, bps: 1001 }] },
    {
      splits: [
        { ...seller, amount: "7000" },
        second,
        { ...third, amount: "1001" },
      ],
    },
    { splits: [seller, second, { ...third, payTo: terms.payer }] },
    { extra: true },
  ])
    assert.throws(() => inspectPQ402Wire(wire, { ...splitTerms, ...change }));
});
