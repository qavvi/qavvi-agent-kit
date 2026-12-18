import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { mainnetQuoteFixture } from "./fixtures/mainnet-quote.mjs";
import {
  inspectVaultApproval,
  rehearseMainnetSwap,
} from "qavvi-agent-kit/solana/mainnet";
import { mainnetReadRpc } from "../src/capsules/devnet-rpc.js";
import { vaultPlan } from "../src/capsules/vault-preview.js";
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { sha256 } from "@noble/hashes/sha2.js";

const reference = JSON.parse(
  readFileSync(new URL("./fixtures/vault-swap.json", import.meta.url)),
);
const instruction = {
  programId: reference.programId,
  accounts: reference.accounts,
  data: Buffer.from(reference.data, "base64"),
};
const expected = {
  publicKey: Buffer.from(reference.publicKey, "base64"),
  amountIn: "500000",
  minimumAmountOut: "27500",
  slot: reference.slot,
  nonce: "0",
  validUntilSlot: 1090,
};

test("the SDK and Rust program agree on every byte of the approval", () => {
  const plan = vaultPlan(expected);
  const { secretKey, publicKey } = ml_dsa44.keygen(
    sha256(Buffer.from("Qavvi public fixture only. Never fund.")),
  );
  assert.deepEqual(Buffer.from(publicKey), expected.publicKey);
  const signature = ml_dsa44.sign(plan.digest, secretKey, {
    extraEntropy: false,
  });
  secretKey.fill(0);
  assert.deepEqual(Buffer.concat([plan.header, signature]), instruction.data);
  assert.deepEqual(plan.accounts, instruction.accounts);
  const result = inspectVaultApproval(instruction, expected);
  assert.equal(result.digest, reference.digest);
  assert.equal(result.destination, reference.accounts[5]);
  assert.equal(result.source, reference.accounts[4]);
  assert.equal(result.vault, reference.accounts[0]);
});

test("a valid signature cannot be reused for an edited floor, input, route, program or authority", () => {
  for (const i of instruction.accounts.keys()) {
    const accounts = instruction.accounts.slice();
    accounts[i] = reference.programId;
    assert.throws(
      () => inspectVaultApproval({ ...instruction, accounts }, expected),
      /accounts/,
    );
  }
  assert.throws(() =>
    inspectVaultApproval(
      { ...instruction, programId: reference.accounts[12] },
      expected,
    ),
  );
  const key = Buffer.from(expected.publicKey);
  key[321] ^= 1;
  assert.throws(() =>
    inspectVaultApproval(instruction, { ...expected, publicKey: key }),
  );
  for (const [offset, patch] of [
    [1, { nonce: "1" }],
    [9, { validUntilSlot: 1089 }],
    [17, { amountIn: "500001" }],
    [25, { minimumAmountOut: "27499" }],
  ]) {
    const data = Buffer.from(instruction.data);
    const value = Object.values(patch)[0];
    data.writeBigUInt64LE(BigInt(value), offset);
    assert.throws(
      () =>
        inspectVaultApproval(
          { ...instruction, data },
          { ...expected, ...patch },
        ),
      /signature/,
    );
  }
  const data = Buffer.from(instruction.data);
  data[data.length - 1] ^= 1;
  assert.throws(
    () => inspectVaultApproval({ ...instruction, data }, expected),
    /signature/,
  );
});

test("vault rejects replay against a later nonce, invalid limits and stale or extended windows", () => {
  for (const patch of [
    { slot: 1091 },
    { slot: 939 },
    { slot: 0 },
    { nonce: "1" },
    { nonce: "01" },
    { nonce: "18446744073709551615" },
    { amountIn: "1000001" },
    { minimumAmountOut: "0" },
    { validUntilSlot: 1091 },
    { slot: 1.5 },
  ]) {
    assert.throws(() =>
      inspectVaultApproval(instruction, { ...expected, ...patch }),
    );
  }
  for (const slot of [940, 1090])
    assert.equal(
      inspectVaultApproval(instruction, { ...expected, slot }).digest,
      reference.digest,
    );
  assert.throws(() =>
    inspectVaultApproval(
      { ...instruction, data: instruction.data.slice(0, -1) },
      expected,
    ),
  );
  assert.throws(() =>
    inspectVaultApproval(
      {
        ...instruction,
        data: Buffer.concat([instruction.data, Buffer.alloc(1)]),
      },
      expected,
    ),
  );
});

test("rehearsal reads public accounts only, never submits, and returns no reusable transaction", async () => {
  const { fetch, calls } = mainnetQuoteFixture();
  const opts = { amountIn: "500000", slippageBps: 50, fetch };
  const first = await rehearseMainnetSwap(opts);
  const second = await rehearseMainnetSwap(opts);
  assert.equal(first.quote.minimumAmountOut, "29753");
  assert.equal(first.transactionBytes, 3064);
  assert.equal(first.authorization, "ML-DSA-44");
  assert.equal(first.feeSignature, "Ed25519");
  assert.equal(first.settled, false);
  assert.equal(first.broadcast, false);
  assert.notEqual(first.digest, second.digest);
  assert.doesNotMatch(
    JSON.stringify(first),
    /privateKey|secretKey|signedTransaction|signatureBytes|publicKey|blockhash/,
  );
  assert.deepEqual(calls, [
    "getGenesisHash",
    "getMultipleAccounts",
    "getGenesisHash",
    "getMultipleAccounts",
  ]);
  for (const patch of [
    { amountIn: "1000001" },
    { sign() {} },
    { address: "test" },
    { feePayer: "x" },
    { endpoint: "x" },
  ]) {
    await assert.rejects(rehearseMainnetSwap({ ...opts, ...patch }));
  }
  assert.equal(calls.length, 4);
});

test("offline command checks the VM input and exact output against the same frozen reserves", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--import=data:text/javascript,globalThis.fetch%3D()%3D%3Eprocess.exit(33)",
      "cli/mainnet-pilot.mjs",
      "--offline",
      "--json",
    ],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), {
    mode: "offline-fixture",
    poolSlot: 482816333,
    digest: reference.digest,
    authorization: "ML-DSA-44",
    amountIn: "500000",
    minimumAmountOut: "27500",
    expectedAmountOut: "28142",
    broadcast: false,
    settled: false,
  });
});

test("pilot RPC rejects unsupported methods, errors and oversized data before deserializing", async () => {
  const { fetch, calls } = mainnetQuoteFixture();
  for (const method of [
    "sendTransaction",
    "simulateTransaction",
    "getLatestBlockhash",
    "requestAirdrop",
  ]) {
    assert.throws(() => mainnetReadRpc(fetch, method, []));
  }
  assert.deepEqual(calls, []);
  for (const response of [
    Response.json({ jsonrpc: "2.0", id: "wrong", result: {} }),
    new Response("oversize", { headers: { "content-length": "4194305" } }),
    new Response(new Uint8Array(32769)),
  ]) {
    await assert.rejects(
      mainnetReadRpc(async () => response, "getGenesisHash", []),
    );
  }
  const child = spawnSync(
    process.execPath,
    ["cli/mainnet-pilot.mjs", "--send"],
    { encoding: "utf8" },
  );
  assert.equal(child.status, 2);
  assert.match(child.stderr, /Usage/);
  assert.equal(child.stdout, "");
});
