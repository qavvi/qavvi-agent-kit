import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createSwapMessage,
  createTokenTransferMessage,
  reviewSolanaTransaction,
  reviewSwap,
  reviewTokenTransfer,
} from "qavvi-agent-kit/solana";
import { createSolanaReview } from "qavvi-agent-kit/solana/review";
import {
  verifyDevnetSettlement,
  verifyDevnetSwapSettlement,
  verifyMainnetSettlement,
} from "qavvi-agent-kit/solana/settlement";

const genesisHash = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const mainnetGenesis = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const tokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const wrapped = "So11111111111111111111111111111111111111112";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const randomKey = () => bs58.encode(randomBytes(32));

// Reorder static writable keys without changing any instruction account.
// RPC accountIndex follows the signed key table, not instruction order.
function reordered(message) {
  const offset = message[0] === 128 ? 5 : 4;
  const first = offset + 32;
  const bytes = Buffer.from(message);
  bytes.copy(message, first, first + 32, first + 64);
  bytes.copy(message, first + 32, first, first + 32);
  const countAt = offset + bytes[offset - 1] * 32 + 32 + 2;
  for (let i = countAt + 1; i <= countAt + bytes[countAt]; i++) {
    if (bytes[i] === 1 || bytes[i] === 2) message[i] = 3 - bytes[i];
  }
}

function checked(amount, decimals) {
  const data = Buffer.alloc(10);
  data[0] = 12;
  data.writeBigUInt64LE(BigInt(amount), 1);
  data[9] = decimals;
  return bs58.encode(data);
}

// Offline only. Real signatures and encrypted reviews over synthetic account
// data and a random blockhash. No wallet adapter or network transport.
async function fixture({
  swap = false,
  reverse = false,
  format = "v0",
  reorder = false,
  hardware = false,
  walletPolicy = false,
  plainMints = false,
  mainnet = false,
  out = 15000n,
} = {}) {
  const seed = randomBytes(32);
  const sender = bs58.encode(ed25519.getPublicKey(seed));
  // A synthetic pool with two ordinary SPL mints, or one with wrapped SOL.
  const first = plainMints
    ? "US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx"
    : wrapped;
  const policy = swap
    ? {
        kind: "raydium-swap",
        genesisHash,
        sender,
        ammConfig: "G7YfJJp1TX1VtzN4V2yhPNSU23AKPSy1U2miRdwAByK5",
        pool: plainMints
          ? "boRYdWhRbTntwN2xRxD9PPTaAV8T7aJrYJysj1cBt8X"
          : "CFRcxrL2shh2PsXJt7v819hWFivp1YYeFGxG5WMiCweq",
        inputMint: reverse ? mint : first,
        outputMint: reverse ? first : mint,
        inputDecimals: reverse ? 6 : 9,
        outputDecimals: reverse ? 9 : 6,
        maxAmountIn: "1100000",
        minAmountOut: "10000",
      }
    : {
        kind: "spl-transfer",
        genesisHash,
        sender,
        recipient: randomKey(),
        mint: reverse ? wrapped : mint,
        decimals: reverse ? 9 : 6,
        maxAmount: "18446744073709551615",
      };
  if (mainnet) {
    policy.genesisHash = mainnetGenesis;
    if (swap) {
      policy.ammConfig = "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP";
      policy.pool = "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4";
    }
  }
  const base = { ...policy, format, recentBlockhash: randomKey() };
  const message = swap
    ? createSwapMessage({
        ...base,
        amountIn: "1000000",
        minimumAmountOut: "12000",
      })
    : createTokenTransferMessage({
        ...base,
        amount: reverse ? "1000000" : "9007199254740993",
      });
  if (reorder) reordered(message);
  const tx = swap
    ? reviewSwap(message, policy)
    : reviewTokenTransfer(message, policy);
  const sig = ed25519.sign(message, seed);
  seed.fill(0);
  const signature = bs58.encode(sig);
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    ...(walletPolicy ? { walletPolicy } : { policy }),
    attest: hardware ? (data) => data : undefined,
  });
  const verifyHardware = hardware
    ? ({ quote, reportData }) => Buffer.from(quote).equals(reportData)
    : undefined;
  const workerPin = worker.fingerprint;
  const input = {
    message,
    policy,
    challenge: randomBytes(32).toString("hex"),
    workerPin,
    verifyHardware,
  };
  let review;
  try {
    const proof = await reviewSolanaTransaction({
      ...input,
      transport: worker,
      walletPolicy,
    });
    review = await createSolanaReview({ ...input, ...proof });
  } finally {
    worker.close();
  }

  const {
    source,
    destination,
    inputVault,
    outputVault,
    inputMint,
    outputMint,
    inputDecimals,
    outputDecimals,
    authority,
  } = tx;
  const keys = swap
    ? [
        sender,
        tx.pool,
        source,
        destination,
        inputVault,
        outputVault,
        tx.observation,
        tx.program,
        authority,
        tx.ammConfig,
        tokenProgram,
        inputMint,
        outputMint,
      ]
    : [sender, source, destination, tokenProgram, tx.mint];
  if (reorder) [keys[1], keys[2]] = [keys[2], keys[1]];
  const preBalances = keys.map(() => 2039280);
  const postBalances = preBalances.slice();
  postBalances[0] -= 5000;
  const preTokenBalances = [],
    postTokenBalances = [];
  function movement(address, owner, mint, decimals, start, delta) {
    const accountIndex = keys.indexOf(address);
    const row = (n) => ({
      accountIndex,
      owner,
      programId: tokenProgram,
      mint,
      uiTokenAmount: {
        amount: String(n),
        decimals,
        uiAmount: Number(n) / 10 ** decimals,
      },
    });
    preTokenBalances.push(row(start));
    postTokenBalances.unshift(row(start + delta));
    if (mint === wrapped) {
      preBalances[accountIndex] += Number(start);
      postBalances[accountIndex] += Number(start + delta);
    }
  }
  const innerInstructions = [];
  if (swap) {
    movement(source, sender, inputMint, inputDecimals, 2000000n, -1000000n);
    movement(destination, sender, outputMint, outputDecimals, 10n, out);
    movement(
      inputVault,
      authority,
      inputMint,
      inputDecimals,
      5000000n,
      1000000n,
    );
    movement(
      outputVault,
      authority,
      outputMint,
      outputDecimals,
      3000000n,
      -out,
    );
    const cpi = (accounts, data) => ({
      accounts: accounts.map((key) => keys.indexOf(key)),
      data,
      stackHeight: 2,
      programIdIndex: keys.indexOf(tokenProgram),
    });
    innerInstructions.push({
      index: 0,
      instructions: [
        cpi(
          [source, inputMint, inputVault, sender],
          checked(tx.amountIn, inputDecimals),
        ),
        cpi(
          [outputVault, outputMint, destination, authority],
          checked(out, outputDecimals),
        ),
      ],
    });
  } else {
    movement(
      source,
      sender,
      tx.mint,
      tx.decimals,
      BigInt(tx.amount),
      -BigInt(tx.amount),
    );
    movement(
      destination,
      tx.recipient,
      tx.mint,
      tx.decimals,
      0n,
      BigInt(tx.amount),
    );
  }
  const record = {
    slot: 123,
    version: format === "v0" ? 0 : "legacy",
    transaction: [
      Buffer.concat([Buffer.of(1), sig, message]).toString("base64"),
      "base64",
    ],
    meta: {
      err: null,
      fee: 5000,
      preBalances,
      postBalances,
      preTokenBalances,
      postTokenBalances,
      innerInstructions,
    },
  };
  const calls = [];
  const verify = (response = record, options = {}, strict = false) =>
    (strict ? verifyDevnetSwapSettlement : verifyDevnetSettlement)({
      review,
      ...(strict
        ? {
            signedTransaction: Uint8Array.of(1, ...sig, ...message),
            expectedChallenge: input.challenge,
            maxFeeLamports: "5000",
          }
        : { signature }),
      workerPin,
      verifyHardware,
      fetch: async (url, init) => {
        assert.equal(url, "https://api.devnet.solana.com");
        const { id, method, params } = JSON.parse(init.body);
        calls.push(method);
        assert.ok(["getGenesisHash", "getTransaction"].includes(method));
        assert.deepEqual(
          params,
          method === "getGenesisHash"
            ? []
            : [
                signature,
                {
                  commitment: "finalized",
                  encoding: "base64",
                  maxSupportedTransactionVersion: 0,
                },
              ],
        );
        return Response.json({
          id,
          jsonrpc: "2.0",
          result: method === "getGenesisHash" ? genesisHash : response,
        });
      },
      ...options,
    });
  const verifySwap = (response, options) => verify(response, options, true);
  const verifyMainnet = () =>
    verifyMainnetSettlement({
      review,
      workerPin,
      verifyHardware,
      expectedSignature: signature,
      expectedChallenge: input.challenge,
      maxFeeLamports: "5000",
    });
  return {
    verify,
    verifySwap,
    verifyMainnet,
    record,
    calls,
    tx,
    signature,
    policy,
    review,
  };
}

for (const swap of [false, true]) {
  test(
    (swap ? "Raydium swap" : "SPL transfer") +
      " verifies mainnet token balances and transfer authorities offline",
    async (t) => {
      let fixtureData;
      let record;
      const net = t.mock.method(globalThis, "fetch", async (url, init) => {
        assert.equal(url, "https://api.mainnet.solana.com");
        const { method, id, params } = JSON.parse(init.body);
        assert.ok(method === "getGenesisHash" || method === "getTransaction");
        assert.deepEqual(
          params,
          method === "getGenesisHash"
            ? []
            : [
                fixtureData.signature,
                {
                  commitment: "finalized",
                  encoding: "base64",
                  maxSupportedTransactionVersion: 0,
                },
              ],
        );
        return Response.json({
          id,
          jsonrpc: "2.0",
          result: method === "getGenesisHash" ? mainnetGenesis : record,
        });
      });
      for (const format of ["v0", "legacy"]) {
        fixtureData = await fixture({
          mainnet: true,
          swap,
          format,
          hardware: true,
          walletPolicy: true,
          reorder: true,
          reverse: format === "legacy",
        });
        record = fixtureData.record;
        const verified = await fixtureData.verifyMainnet();
        assert.equal(verified.network, "mainnet-beta");
        assert.equal(verified.hardwareVerified, true);
        assert.equal(verified.kind, fixtureData.tx.kind);
        assert.equal(verified.signature, fixtureData.signature);
        assert.equal(verified.source, fixtureData.tx.source);
        assert.equal(verified.destination, fixtureData.tx.destination);
        if (swap) {
          assert.equal(verified.amountIn, fixtureData.tx.amountIn);
          assert.equal(verified.amountOut, "15000");
          assert.equal(verified.minimumAmountOut, "12000");
        } else assert.equal(verified.amount, fixtureData.tx.amount);
        const before = net.mock.callCount();
        await assert.rejects(fixtureData.verify(), /devnet review/);
        assert.equal(net.mock.callCount(), before);
        assert.deepEqual(fixtureData.calls, []);
        const changes = [
          (m) => (m.postTokenBalances[0].uiTokenAmount.amount = "1"),
          (m) => (m.preTokenBalances[1].owner = randomKey()),
          (m) => (m.postTokenBalances[0].mint = randomKey()),
          (m) => m.preTokenBalances.pop(),
          (m) => m.fee++,
        ];
        if (swap)
          changes.push(
            (m) => m.innerInstructions[0].instructions.pop(),
            (m) => (m.innerInstructions[0].instructions[0].accounts[0] = 0),
            (m) => (m.postTokenBalances[1].uiTokenAmount.amount = "0"),
          );
        for (const edit of changes) {
          record = structuredClone(fixtureData.record);
          edit(record.meta);
          await assert.rejects(fixtureData.verifyMainnet());
        }
      }
      if (swap) {
        fixtureData = await fixture({
          mainnet: true,
          swap,
          hardware: true,
          out: 11999n,
        });
        record = fixtureData.record;
        await assert.rejects(fixtureData.verifyMainnet(), /output floor/);
      }
    },
  );
}

const walletSwap = {
  swap: true,
  plainMints: true,
  hardware: true,
  walletPolicy: true,
};

test("hardware swap settlement matches the signed wallet bytes, snapshots inputs and tolerates read-only rechecks", async () => {
  for (const format of ["legacy", "v0"]) {
    const f = await fixture({
      ...walletSwap,
      format,
      reverse: format === "v0",
    });
    const signedTransaction = Buffer.from(f.record.transaction[0], "base64");
    const review = structuredClone(f.review);
    const result = f.verifySwap(undefined, { signedTransaction, review });
    signedTransaction.fill(0);
    review.challenge = "0".repeat(64);
    const verified = await result;
    assert.equal(verified.hardwareVerified, true);
    assert.equal(verified.signature, f.signature);
    assert.equal(verified.kind, "raydium-swap");
    assert.equal(verified.amountOut, "15000");
    assert.equal(verified.minimumAmountOut, "12000");
    assert.deepEqual(verified, await f.verify());
    await assert.rejects(f.verifySwap(null), { code: "QAVVI_NOT_FINALIZED" });
    assert.deepEqual(verified, await f.verifySwap());
  }
});

test("swap verification rejects unverifiable or different wallet sessions before RPC disclosure", async () => {
  const f = await fixture(walletSwap);
  const signed = Buffer.from(f.record.transaction[0], "base64");
  for (const edit of [
    (bytes) => (bytes[0] = 2),
    (bytes) => bytes.fill(0, 1, 65),
    (bytes) => bytes[1]++,
    (bytes) => bytes[bytes.length - 2]++,
  ]) {
    const signedTransaction = new Uint8Array(signed);
    edit(signedTransaction);
    await assert.rejects(f.verifySwap(undefined, { signedTransaction }));
  }
  const other = await fixture(walletSwap);
  for (const options of [
    { verifyHardware: undefined },
    { verifyHardware: () => false },
    { workerPin: "0".repeat(64) },
    { expectedChallenge: other.review.challenge },
    { signedTransaction: Buffer.from(other.record.transaction[0], "base64") },
    { signedTransaction: Uint8Array.of(...signed, 0) },
    { signedTransaction: new Uint8Array(1233) },
    { signedTransaction: null },
    { signedTransaction: f.record.transaction[0] },
    { maxFeeLamports: "0" },
    { maxFeeLamports: 5000 },
  ])
    await assert.rejects(f.verifySwap(undefined, options));
  assert.deepEqual(f.calls, []);
  for (const options of [{ swap: true }, { hardware: true }]) {
    const wrong = await fixture(options);
    await assert.rejects(
      wrong.verifySwap(undefined, { verifyHardware: () => true }),
    );
    assert.deepEqual(wrong.calls, []);
  }
});

test("wallet swap settlement requires a successful matching record and enforces the separate fee cap", async () => {
  const f = await fixture(walletSwap);
  const other = await fixture(walletSwap);
  await assert.rejects(f.verifySwap(other.record), /differs/);
  await assert.rejects(
    f.verifySwap(undefined, { maxFeeLamports: "4999" }),
    /fee exceeds/,
  );
  await rejectChanges({ record: f.record, verify: f.verifySwap }, [
    (meta) => (meta.err = { InstructionError: [0, 1] }),
    (meta) => (meta.status = { Err: null }),
    (meta) => (meta.innerInstructions = null),
    (meta) => (meta.postTokenBalances = null),
    (meta) => (meta.preTokenBalances[0].owner = randomKey()),
    (meta) => (meta.postTokenBalances[0].uiTokenAmount.amount = "12000"),
    (meta) => (meta.preTokenBalances[1].mint = randomKey()),
    (meta) => meta.postBalances[1]++,
  ]);
});

for (const format of ["legacy", "v0"]) {
  for (const reverse of [false, true]) {
    test(
      format +
        " reconciles " +
        (reverse ? "wrapped SOL" : "an SPL transfer above 2^53") +
        " exactly",
      async () => {
        const { verify, tx, calls, signature } = await fixture({
          format,
          reverse,
          reorder: format === "v0",
        });
        const {
          kind,
          sender,
          recipient,
          mint,
          decimals,
          amount,
          source,
          destination,
        } = tx;
        const result = await verify();
        assert.ok(Object.isFrozen(result));
        assert.deepEqual(result, {
          kind,
          sender,
          recipient,
          mint,
          decimals,
          amount,
          source,
          destination,
          slot: 123,
          fee: 5000,
          signature,
          hardwareVerified: false,
        });
        assert.deepEqual(calls, ["getGenesisHash", "getTransaction"]);
      },
    );
    test(
      format +
        " reconciles both sides of a CPMM swap with wrapped SOL as " +
        (reverse ? "output" : "input"),
      async () => {
        const out = reverse ? 12000n : 15000n;
        const { verify, tx, calls, signature } = await fixture({
          format,
          swap: true,
          reverse,
          reorder: format === "legacy",
          hardware: true,
          out,
        });
        const {
          kind,
          sender,
          pool,
          inputMint,
          outputMint,
          inputDecimals,
          outputDecimals,
          source,
          destination,
          inputVault,
          outputVault,
          amountIn,
          minimumAmountOut,
        } = tx;
        const result = await verify();
        assert.ok(Object.isFrozen(result));
        assert.deepEqual(result, {
          kind,
          sender,
          pool,
          inputMint,
          outputMint,
          inputDecimals,
          outputDecimals,
          source,
          destination,
          inputVault,
          outputVault,
          amountIn,
          minimumAmountOut,
          amountOut: out.toString(),
          slot: 123,
          fee: 5000,
          signature,
          hardwareVerified: true,
        });
        assert.deepEqual(calls, ["getGenesisHash", "getTransaction"]);
      },
    );
  }
}

async function rejectChanges(fixture, edits) {
  for (const edit of edits) {
    const record = structuredClone(fixture.record);
    edit(record.meta);
    await assert.rejects(fixture.verify(record), undefined, edit.toString());
  }
}

test("SPL and swap settlement keep token evidence and check the shared RPC counters", async () => {
  for (const swap of [false, true]) {
    const f = await fixture({ swap });
    const expected = await f.verify();
    f.record.transactionIndex = 0;
    f.record.meta.computeUnitsConsumed = 0;
    f.record.meta.rewards = [];
    assert.deepEqual(await f.verify(), expected);
    await rejectChanges(f, [
      (m) => (m.computeUnitsConsumed = "0"),
      (m) => (m.rewards = [{}]),
      (m) => (m.error = "unexpected"),
    ]);
    await assert.rejects(f.verify({ ...f.record, transactionIndex: "0" }));
  }
});

test("static messages reject malformed or nonempty lookup metadata", async () => {
  for (const format of ["legacy", "v0"]) {
    const f = await fixture({ format, swap: format === "v0" });
    f.record.meta.loadedAddresses = { writable: [], readonly: [] };
    await f.verify();
    await rejectChanges(f, [
      (m) => (m.loadedAddresses = null),
      (m) => delete m.loadedAddresses.writable,
      (m) => (m.loadedAddresses.readonly = ""),
      (m) => m.loadedAddresses.writable.push(randomKey()),
      (m) => m.loadedAddresses.readonly.push(randomKey()),
    ]);
  }
});

test("SPL accounts and swap vaults must exist even when their lamport delta is zero", async () => {
  for (const swap of [false, true]) {
    const f = await fixture({ swap });
    await rejectChanges(
      f,
      f.record.meta.preTokenBalances
        .filter((entry) => entry.mint !== wrapped)
        .map(({ accountIndex }) => (m) => {
          m.preBalances[accountIndex] = 0;
          m.postBalances[accountIndex] = 0;
        }),
    );
  }
});

test("pre and post balances require exact token identity, account coverage and canonical u64 amounts", async () => {
  const f = await fixture();
  for (const field of ["preTokenBalances", "postTokenBalances"]) {
    await rejectChanges(f, [
      (m) => delete m[field],
      (m) => m[field].pop(),
      (m) => m[field].push(m[field][0]),
      (m) => (m[field][0].accountIndex = m[field][1].accountIndex),
      (m) => (m[field][0].accountIndex = 0),
      (m) => (m[field][0].accountIndex = "1"),
      (m) => (m[field][0].mint = randomKey()),
      (m) => (m[field][0].owner = randomKey()),
      (m) => delete m[field][0].owner,
      (m) =>
        (m[field][0].programId = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"),
      (m) => delete m[field][0].programId,
      (m) => m[field][0].uiTokenAmount.decimals++,
      ...[
        0,
        "0",
        "01",
        "1e2",
        "-1",
        "18446744073709551616",
        "9007199254740992",
      ].map((amount) => (m) => (m[field][0].uiTokenAmount.amount = amount)),
    ]);
  }
  await rejectChanges(f, [
    (m) => m.postBalances[1]++,
    (m) => m.fee++,
    (m) => m.postBalances.pop(),
    (m) => m.innerInstructions.push({ index: 0, instructions: [] }),
  ]);
});

test("Raydium requires actual input and output, both matching vaults, recorded CPIs and no other SOL movements", async () => {
  const below = await fixture({ swap: true, out: 11999n });
  await assert.rejects(below.verify(), /output floor/);
  const f = await fixture({ swap: true });
  await rejectChanges(f, [
    ...[0, 1, 2, 3].map(
      (i) => (m) => (m.postTokenBalances[i].uiTokenAmount.amount = "1"),
    ),
    ...[0, 1, 2, 3].map(
      (i) => (m) => (m.preTokenBalances[i].owner = randomKey()),
    ),
    (m) => m.postBalances[2]--,
    (m) => m.postBalances[4]++,
    (m) => m.postBalances[1]++,
    (m) => delete m.innerInstructions,
    (m) => m.innerInstructions[0].instructions.pop(),
    (m) => m.innerInstructions[0].instructions.reverse(),
    (m) => m.innerInstructions[0].instructions.push({}),
    (m) => m.innerInstructions[0].index++,
    (m) => m.innerInstructions[0].instructions[0].programIdIndex++,
    (m) => (m.innerInstructions[0].instructions[1].accounts[3] = 0),
    (m) => (m.innerInstructions[0].instructions[1].data = checked(14999n, 6)),
    (m) => m.innerInstructions[0].instructions[0].stackHeight++,
  ]);
  const wrappedTransfer = await fixture({ reverse: true });
  await rejectChanges(wrappedTransfer, [
    (m) => m.postBalances[1]++,
    (m) => m.postBalances[2]--,
  ]);
});

for (const swap of [false, true])
  test(
    (swap ? "Swap" : "SPL") +
      " settlement requires the original hardware review, wallet signature and exact finalized transaction",
    async () => {
      const { verify, record, calls, review } = await fixture({
        swap,
        hardware: true,
      });
      for (const patch of [
        { workerPin: "a".repeat(64) },
        { verifyHardware: undefined },
        { verifyHardware: () => false },
        { signature: bs58.encode(randomBytes(64)) },
        {
          review: {
            ...review,
            policy: { ...review.policy, genesisHash: randomKey() },
          },
        },
      ])
        await assert.rejects(verify(record, patch));
      assert.deepEqual(calls, []);
      await assert.rejects(verify(null), { code: "QAVVI_NOT_FINALIZED" });
      await assert.rejects(
        verify({
          ...record,
          transaction: [record.transaction[0] + "A", "base64"],
        }),
      );
      await assert.rejects(
        verify({
          ...record,
          meta: { ...record.meta, err: { InstructionError: [0, 1] } },
        }),
      );
      await assert.rejects(verify({ ...record, version: "legacy" }));
    },
  );
