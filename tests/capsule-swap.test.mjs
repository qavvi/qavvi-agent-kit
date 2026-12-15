import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import bs58 from "bs58";
import {
  createSolanaWorker,
  createSwapMessage,
  reviewSwap,
  reviewSolanaTransaction,
  signReviewedTransfer,
} from "qavvi-agent-kit/solana";
import {
  normalizeSwapPolicy,
  assertSwapAccounts,
} from "../src/capsules/swap.js";
import { parseInstruction, encodeInstruction } from "../src/capsules/wire.js";
import { TOKEN_PROGRAM_ID } from "../src/capsules/token.js";

// Canonical WSOL/USDC pool, synthetic sender, blockhash and amounts. Offline only.
const policy = {
  kind: "raydium-swap",
  genesisHash: "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d",
  sender: "29d2S7vB453rNYFdR5Ycwt7y9haRT5fwVwL9zTmBhfV2",
  pool: "47hq28mcL7q5GhBg7epyGF2dnuJd4MKFt8QhT7CzYUp4",
  ammConfig: "BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP",
  inputMint: "So11111111111111111111111111111111111111112",
  outputMint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  inputDecimals: 9,
  outputDecimals: 6,
  maxAmountIn: "10000000",
  minAmountOut: "10000",
};
const sample = {
  ...policy,
  amountIn: "1000000",
  minimumAmountOut: "10000",
  recentBlockhash: "4Ss5JMkXAD9Z7cktFEdrqeMuT6jGMF1pVozTyPHZ6zT4",
  format: "v0",
};

const message = (patch = {}) => createSwapMessage({ ...sample, ...patch });
const program = "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C";

test("legacy and v0 match Raydium's SwapBaseInput account order and bytes", () => {
  // SHA-256 of independently compiled web3.js TransactionMessage bytes.
  // Keys and discriminator from raydium-io/raydium-idl, raydium_cpmm/raydium_cp_swap.json.
  // Source and destination from @solana/spl-token's getAssociatedTokenAddressSync.
  for (const [format, digest] of [
    [
      "legacy",
      "6169b8c1da1a6e2d0549a02e63a24c60ec1d9b77d33a3c6a779ee1650d93189b",
    ],
    ["v0", "1fc26b00fcf6f578bc2b5c7dd0660c390b4360a4dead17877d65e5bc353cd313"],
  ]) {
    const bytes = message({ format });
    assert.equal(createHash("sha256").update(bytes).digest("hex"), digest);
    const result = reviewSwap(bytes, policy);
    assert.ok(Object.isFrozen(result));
    assert.equal(result.format, format);
    assert.equal(result.program, program);
    assert.equal(
      result.inputVault,
      "9tAoQUNB1wKnBSUyc6ukg2pWbeofZJVHxur2UaRBZNZc",
    );
    assert.equal(
      result.outputVault,
      "BArWLNarRzS7N1GCwBjNgVnC4866c8oJNRqhb5axf6y4",
    );
    assert.equal(
      result.observation,
      "AwXcFysn5vntDyiGo9hXDhTMFSg2in7hxj8ED51oZgqo",
    );
    assert.equal(
      result.authority,
      "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL",
    );
    assert.equal(result.amountIn, sample.amountIn);
    assert.equal(result.minimumAmountOut, sample.minimumAmountOut);
  }
});

test("canonical pool and CPMM program are cluster-specific", () => {
  const devnet = {
    ...policy,
    genesisHash: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG",
    ammConfig: "G7YfJJp1TX1VtzN4V2yhPNSU23AKPSy1U2miRdwAByK5",
    pool: "CFRcxrL2shh2PsXJt7v819hWFivp1YYeFGxG5WMiCweq",
  };
  assert.equal(
    reviewSwap(message(devnet), devnet).program,
    "DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb",
  );
  assert.throws(() => reviewSwap(message(), devnet));
  assert.throws(() => reviewSwap(message(devnet), policy));
  assert.ok(Object.isFrozen(normalizeSwapPolicy(policy)));
  for (const change of [
    { kind: "swap" },
    { extra: 1 },
    { genesisHash: policy.sender },
    { genesisHash: devnet.genesisHash },
    { inputDecimals: 6 },
    { outputDecimals: 256 },
    { outputDecimals: -0 },
    { outputMint: policy.inputMint },
    { inputMint: policy.sender },
    { sender: policy.pool },
    { ammConfig: policy.sender },
    { pool: policy.sender },
    { maxAmountIn: 1000 },
    { minAmountOut: "00" },
    { minAmountOut: "0" },
    { maxAmountIn: "18446744073709551616" },
  ])
    assert.throws(() => normalizeSwapPolicy({ ...policy, ...change }));
});

test("wrong instruction, program, account, privilege or amount fails closed", () => {
  const original = parseInstruction(message());
  const reject = (patch) =>
    assert.throws(() =>
      reviewSwap(encodeInstruction({ ...original, ...patch }), policy),
    );
  reject({ program: sample.recentBlockhash });
  reject({ accounts: [...original.accounts, original.accounts[3]] });
  reject({ accounts: original.accounts.slice(0, -1) });
  for (const [i, meta] of original.accounts.entries()) {
    const replace = (change) =>
      original.accounts.with(i, { ...meta, ...change });
    reject({
      accounts: replace({ address: sample.recentBlockhash, signer: false }),
    });
    if (i > 0)
      reject({
        accounts: original.accounts.map((item) =>
          item.address === meta.address
            ? { ...item, writable: !meta.writable }
            : item,
        ),
      });
  }
  // SwapBaseOutput has the same length and account list but different terms.
  const exactOutput = original.data.slice();
  exactOutput.set([55, 217, 98, 86, 163, 74, 180, 173]);
  reject({ data: exactOutput });
  reject({ data: original.data.slice(0, 23) });
  reject({ data: Uint8Array.of(...original.data, 0) });
  assert.throws(() =>
    reviewSwap(message({ sender: sample.recentBlockhash }), policy),
  );
  const bytes = message();
  const instructionCount = 5 + bytes[4] * 32 + 32;
  const doubled = Uint8Array.of(
    ...bytes.slice(0, instructionCount),
    2,
    ...bytes.slice(instructionCount + 1, -1),
    ...bytes.slice(instructionCount + 1),
  );
  assert.throws(() => reviewSwap(doubled, policy));
  assert.throws(() => reviewSwap(bytes.with(-1, 1), policy));
  for (const offset of [8, 16]) {
    const data = original.data.slice();
    data.fill(0, offset, offset + 8);
    reject({ data });
  }
  assert.throws(
    () => reviewSwap(message({ amountIn: "10000001" }), policy),
    /input/,
  );
  assert.throws(
    () => reviewSwap(message({ minimumAmountOut: "9999" }), policy),
    /floor/,
  );
  assert.throws(() => message({ amountIn: "0" }));
  assert.throws(() => message({ minimumAmountOut: "0" }));
  const max = "18446744073709551615";
  assert.equal(
    reviewSwap(message({ amountIn: max }), { ...policy, maxAmountIn: max })
      .amountIn,
    max,
  );
});
function info(data, owner = TOKEN_PROGRAM_ID) {
  return { owner, executable: false, data };
}
function mint(decimals) {
  const data = Buffer.alloc(82);
  data[44] = decimals;
  data[45] = 1;
  return info(data);
}
function token(mint, owner) {
  const data = Buffer.alloc(165);
  data.set(bs58.decode(mint));
  data.set(bs58.decode(owner), 32);
  data.writeBigUInt64LE(10000000n, 64);
  data[108] = 1;
  if (mint === policy.inputMint) {
    data[109] = 1;
    data.writeBigUInt64LE(2039280n, 113);
  }
  return info(data);
}
// Synthetic packed pool, fee config (index 5), oracle and token state.
function accounts(swap) {
  const {
    sender,
    authority,
    pool,
    ammConfig,
    observation,
    inputMint,
    outputMint,
    inputDecimals,
    outputDecimals,
  } = swap;
  const forward = inputMint === policy.inputMint;
  const state = Buffer.alloc(637);
  state.set([247, 237, 227, 245, 215, 195, 222, 70]);
  for (const [offset, key] of [
    [8, ammConfig],
    [72, forward ? swap.inputVault : swap.outputVault],
    [104, forward ? swap.outputVault : swap.inputVault],
    [168, policy.inputMint],
    [200, policy.outputMint],
    [232, TOKEN_PROGRAM_ID],
    [264, TOKEN_PROGRAM_ID],
    [296, observation],
  ])
    state.set(bs58.decode(key), offset);
  state.set([253, 0, 9, 9, 6], 328);
  const config = Buffer.alloc(236);
  config.set([218, 244, 33, 104, 203, 203, 43, 111, 254, 0, 5, 0]);
  const oracle = Buffer.alloc(4075);
  oracle.set([122, 174, 197, 53, 129, 9, 165, 132]);
  oracle.set(bs58.decode(pool), 11);
  return [
    info(state, program),
    info(config, program),
    info(oracle, program),
    mint(inputDecimals),
    mint(outputDecimals),
    token(inputMint, sender),
    token(outputMint, sender),
    token(inputMint, authority),
    token(outputMint, authority),
  ];
}
function rpc(swap, rows) {
  return {
    getGenesisHash: () => swap.genesisHash,
    isBlockhashValid: (hash) => ({ value: hash === swap.recentBlockhash }),
    getMultipleAccountsInfoAndContext(keys, commitment) {
      assert.equal(commitment, "confirmed");
      assert.deepEqual(
        keys.map((key) => key.toBase58()),
        [
          swap.pool,
          swap.ammConfig,
          swap.observation,
          swap.inputMint,
          swap.outputMint,
          swap.source,
          swap.destination,
          swap.inputVault,
          swap.outputVault,
        ],
      );
      return { context: { slot: 120 }, value: rows };
    },
  };
}

test("both directions check the same pool and inverse vaults at a confirmed slot", async () => {
  const reverse = {
    ...policy,
    inputMint: policy.outputMint,
    outputMint: policy.inputMint,
    inputDecimals: policy.outputDecimals,
    outputDecimals: policy.inputDecimals,
  };
  for (const terms of [policy, reverse]) {
    const swap = reviewSwap(message(terms), terms);
    await assertSwapAccounts(swap, rpc(swap, accounts(swap)));
    assert.throws(() =>
      reviewSwap(message(terms), terms === policy ? reverse : policy),
    );
  }
});

test("refuse changed pool, disabled swaps, wrong token owner, mint or balances", async () => {
  const swap = reviewSwap(message(), policy);
  for (let index = 0; index < 9; index++) {
    const rows = accounts(swap);
    rows[index].owner = policy.sender;
    await assert.rejects(assertSwapAccounts(swap, rpc(swap, rows)));
  }
  for (const [index, offset] of [
    [0, 0],
    [0, 8],
    [0, 72],
    [0, 104],
    [0, 168],
    [0, 200],
    [0, 232],
    [0, 264],
    [0, 296],
    [0, 328],
    [0, 331],
    [0, 332],
    [1, 0],
    [1, 8],
    [1, 10],
    [2, 0],
    [2, 11],
    [3, 44],
    [4, 44],
    [5, 32],
    [6, 0],
    [6, 32],
    [7, 32],
    [8, 0],
  ]) {
    const rows = accounts(swap);
    rows[index].data[offset] ^= 1;
    await assert.rejects(assertSwapAccounts(swap, rpc(swap, rows)));
  }
  for (const edit of [
    (rows) => (rows[0].data[329] = 4),
    (rows) => rows[0].data.writeBigUInt64LE(9999999999n, 373),
    (rows) => rows[5].data.writeBigUInt64LE(999999n, 64),
    (rows) => (rows[6].data[108] = 2),
    (rows) => (rows[7].data[72] = 1),
    (rows) => rows[8].data.writeBigUInt64LE(9999n, 64),
  ]) {
    const rows = accounts(swap);
    edit(rows);
    await assert.rejects(assertSwapAccounts(swap, rpc(swap, rows)));
  }
});

test("wallet checks both snapshots, exact minimum output and consumed challenge before signing", async (t) => {
  const secret = randomBytes(32);
  const terms = {
    ...policy,
    sender: bs58.encode(ed25519.getPublicKey(secret)),
  };
  const bytes = message(terms);
  const swap = reviewSwap(bytes, terms);
  const worker = await createSolanaWorker({
    seed: randomBytes(32),
    policy: terms,
  });
  t.after(() => worker.close());
  const request = {
    message: bytes,
    policy: terms,
    workerPin: worker.fingerprint,
    challenge: randomBytes(32).toString("hex"),
  };
  const disclosure = await reviewSolanaTransaction({
    ...request,
    transport: worker,
  });
  const rows = accounts(swap);
  const connection = rpc(swap, rows);
  const calls = [];
  const wallet = {
    ...request,
    ...disclosure,
    connection: {
      ...connection,
      getMultipleAccountsInfoAndContext(...args) {
        calls.push("read");
        return connection.getMultipleAccountsInfoAndContext(...args);
      },
    },
    confirm(review) {
      assert.deepEqual(review.transfer, swap);
      calls.push("approve");
      return true;
    },
    consume(id) {
      assert.equal(id, request.challenge);
      calls.push("consume");
      return true;
    },
    signTransaction(unsigned) {
      calls.push("sign");
      unsigned.set(ed25519.sign(unsigned.subarray(65), secret), 1);
      return unsigned;
    },
  };
  for (const minimumAmountOut of ["9999", "10001"]) {
    await assert.rejects(
      signReviewedTransfer({
        ...wallet,
        message: message({ ...terms, minimumAmountOut }),
      }),
    );
  }
  assert.deepEqual(calls, []);
  await assert.rejects(
    signReviewedTransfer({
      ...wallet,
      confirm(review) {
        rows[6].data[32] ^= 1;
        return wallet.confirm(review);
      },
    }),
    /authority/,
  );
  assert.deepEqual(calls, ["read", "approve", "read"]);
  calls.length = 0;
  rows[6].data[32] ^= 1;
  const signed = await signReviewedTransfer(wallet);
  assert.deepEqual(calls, ["read", "approve", "read", "consume", "sign"]);
  assert.deepEqual(signed.subarray(65), bytes);
  assert.ok(
    ed25519.verify(signed.subarray(1, 65), bytes, bs58.decode(terms.sender)),
  );
});
