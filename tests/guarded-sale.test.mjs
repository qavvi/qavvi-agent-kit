import assert from "node:assert/strict";
import { test } from "node:test";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import {
  guardedSaleInstructions,
  buildGuardedSale,
  verifyGuardedSale,
} from "../src/guarded-sale.mjs";
import {
  deriveLaunchGuard,
  launchGuardToken2022,
  assertLaunchGuard,
} from "../src/launch-guard.mjs";

const seed = (tag) => sha256(Buffer.from("Guarded Sale fixture only " + tag));
const key = (tag) => bs58.encode(ed25519.getPublicKey(seed(tag)));
const { publicKey, secretKey } = ml_dsa44.keygen(seed("project"));
secretKey.fill(0);
const policy = {
  creator: key("creator"),
  mint: key("mint"),
  publicKey,
  unlockAt: 1800000000,
  noticeSeconds: 86400,
  capAmount: "10000000",
};
const condition = {
  slot: 1000,
  validUntilSlot: 1150,
  horizonSeconds: 8640,
  expectedNonce: "1",
  minLocked: "12000000",
  requireNoPending: true,
};
const terms = {
  buyer: key("buyer"),
  seller: key("seller"),
  lamports: "15001",
  amount: "2000000",
  decimals: 6,
  blockhash: key("blockhash"),
};

function signed(p = policy, c = condition, t = terms) {
  const wire = buildGuardedSale(p, c, t);
  assert.equal(wire[0], 2);
  assert.ok(wire.subarray(1, 129).every((n) => n === 0));
  wire.set(ed25519.sign(wire.subarray(129), seed("buyer")), 1);
  wire.set(ed25519.sign(wire.subarray(129), seed("seller")), 65);
  return wire;
}

test("legacy message pins three instructions and both signatures in 565 bytes", () => {
  const wire = signed();
  assert.equal(wire.length, 565);
  assert.equal(verifyGuardedSale(policy, condition, terms, wire), true);
  // Independently decoded with web3.js and the SPL-token TransferChecked parser.
  assert.equal(
    Buffer.from(sha256(wire)).toString("hex"),
    "055beb0196c0f09690bde6c8d6adf197e0b2a0ded5db9613712d06c622df3e8a",
  );
  assert.deepEqual(Array.from(wire.subarray(129, 133)), [2, 0, 6, 10]);
  assert.equal(bs58.encode(wire.subarray(133, 165)), terms.buyer);
  assert.equal(bs58.encode(wire.subarray(165, 197)), terms.seller);
  assert.equal(wire[485], 3);
  const [guard, pay, transfer] = guardedSaleInstructions(
    policy,
    condition,
    terms,
  );
  assert.equal(guard.data[0], 7);
  assert.equal(guard.data.at(-1), terms.decimals);
  assert.deepEqual(
    guard.data.slice(1, -1),
    assertLaunchGuard(policy, condition).data.slice(1),
  );
  assert.deepEqual(
    guard.keys.slice(3).map((k) => k.address),
    [
      terms.buyer,
      terms.seller,
      transfer.keys[0].address,
      transfer.keys[2].address,
    ],
  );
  assert.deepEqual(
    guard.keys.slice(3).map((k) => k.signer),
    [true, true, false, false],
  );
  assert.equal(pay.program, "11111111111111111111111111111111");
  assert.deepEqual(
    pay.keys.map((k) => k.address),
    [terms.buyer, terms.seller],
  );
  assert.equal(
    Buffer.from(pay.data).toString("hex"),
    "02000000993a000000000000",
  );
  assert.equal(transfer.program, "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
  assert.deepEqual(
    transfer.keys.map((k) => k.address),
    [
      "5Nf5SgoLoDnejpe4oEtttHQCvos14FyygCtPT8C13TA9",
      policy.mint,
      "4VJ5rTzhiCctTtGW3QeAWKZCmRGqpe4GW47xJhcUvhse",
      terms.seller,
    ],
  );
  assert.equal(
    Buffer.from(transfer.data).toString("hex"),
    "0c80841e000000000006",
  );
});

test("Token-2022 binds its own vault and trader ATAs, signature cannot cross programs", () => {
  const extended = { ...policy, tokenProgram: launchGuardToken2022 };
  const wire = signed(extended);
  const [guard, , transfer] = guardedSaleInstructions(
    extended,
    condition,
    terms,
  );
  assert.equal(transfer.program, launchGuardToken2022);
  assert.equal(
    guard.keys[2].address,
    "91BkkPibAegCP3CfjDByrkbLNX6VZo5Qp7nvin35Jnny",
  );
  assert.equal(
    deriveLaunchGuard(extended).destination,
    "FTPGPszoW6ZJtoez4k6NWKMxvTTx2dSYyjc4ZLiFGHyp",
  );
  assert.deepEqual(
    transfer.keys.map((k) => k.address),
    [
      "EGopaTStnQDW3CcKKU3YtChJgJjRQMhjftW9ZoH6KA2M",
      policy.mint,
      "GTp6cbNnRrjjyRgjdtVxm6gxVngrcgKyeibQqaC7wAaN",
      terms.seller,
    ],
  );
  assert.equal(verifyGuardedSale(extended, condition, terms, wire), true);
  assert.throws(() => verifyGuardedSale(policy, condition, terms, wire));
});

test("reject absent, swapped or edited signatures, message changes and noncanonical packets", () => {
  const check = (wire) => verifyGuardedSale(policy, condition, terms, wire);
  const wire = signed();
  assert.throws(
    () => check(buildGuardedSale(policy, condition, terms)),
    /buyer/,
  );
  assert.throws(() => check(wire.subarray(0, wire.length - 1)));
  assert.throws(() => check(Buffer.concat([wire, Buffer.alloc(1)])));
  const swap = wire.slice();
  swap.set(wire.subarray(1, 65), 65);
  swap.set(wire.subarray(65, 129), 1);
  assert.throws(() => check(swap), /buyer/);
  for (const offset of [
    0, 1, 65, 128, 129, 133, 453, 485, 487, 495, 534, 559,
  ]) {
    const changed = wire.slice();
    changed[offset] ^= 1;
    assert.throws(() => check(changed));
  }
});

test("even correctly signed weaker terms or a different policy fail buyer verification", () => {
  const check = (wire) => verifyGuardedSale(policy, condition, terms, wire);
  for (const patch of [
    { minLocked: "1" },
    { expectedNonce: "2" },
    { requireNoPending: false },
    { horizonSeconds: 1 },
    { validUntilSlot: 1100 },
  ])
    assert.throws(
      () => check(signed(policy, { ...condition, ...patch })),
      /transaction/,
    );
  for (const patch of [
    { unlockAt: 1 },
    { noticeSeconds: 86401 },
    { capAmount: "999999" },
    { mint: key("other") },
  ])
    assert.throws(() => check(signed({ ...policy, ...patch })), /transaction/);
  for (const patch of [
    { lamports: "15002" },
    { amount: "1999999" },
    { decimals: 9 },
    { blockhash: key("other") },
  ])
    assert.throws(
      () => check(signed(policy, condition, { ...terms, ...patch })),
      /transaction/,
    );
});

test("reject identity overlap, invalid signers, noncanonical amounts and unrequested extras", () => {
  for (const patch of [
    { buyer: terms.seller },
    { buyer: policy.mint },
    { seller: policy.creator },
    { seller: deriveLaunchGuard(policy).guard },
    { buyer: deriveLaunchGuard(policy).vault },
    { buyer: bs58.encode(Uint8Array.of(1, ...new Uint8Array(31))) },
    { lamports: 0 },
    { lamports: "0" },
    { amount: "01" },
    { amount: "18446744073709551616" },
    { decimals: -0 },
    { decimals: 19 },
    { decimals: 0.3 },
    { blockhash: "bad" },
    { destination: terms.buyer },
  ])
    assert.throws(() =>
      buildGuardedSale(policy, condition, { ...terms, ...patch }),
    );
});
