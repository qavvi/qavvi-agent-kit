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
import { verifyDevnetSettlement } from "qavvi-agent-kit/solana/settlement";

const genesisHash = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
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
  out = 15000n,
} = {}) {
  const seed = randomBytes(32);
  const sender = bs58.encode(ed25519.getPublicKey(seed));
  const policy = swap
    ? {
        kind: "raydium-swap",
        genesisHash,
        sender,
        ammConfig: "G7YfJJp1TX1VtzN4V2yhPNSU23AKPSy1U2miRdwAByK5",
        pool: "CFRcxrL2shh2PsXJt7v819hWFivp1YYeFGxG5WMiCweq",
        inputMint: reverse ? mint : wrapped,
        outputMint: reverse ? wrapped : mint,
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
    policy,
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
  const verify = (response = record, options = {}) =>
    verifyDevnetSettlement({
      review,
      signature,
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
  return { verify, record, calls, tx, signature, policy, review };
}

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
