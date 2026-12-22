// Synthetic data only. This module never receives wallet input or an RPC URL.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { Socket } from "node:net";
import bs58 from "bs58";
import { ed25519 } from "@noble/curves/ed25519.js";
import { createSolanaWorker, reviewSolanaTransaction } from "qavvi-agent-kit/solana";
import { createSolanaReview } from "qavvi-agent-kit/solana/review";

const genesisHash = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const programId = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const slot = 400000000;
const amount = "1000000";

// Only the child process's two settlement modules resolve their hardware
// dependency here. Neither the production loader nor the SDK is modified.
let workerPin;
export function selectFixture(pin) {
  workerPin = pin;
}
function verifyHardware({ quote, reportData }) {
  return Buffer.from(quote).equals(reportData);
}
export function paymentTrust() {
  assert(workerPin);
  return { workerPin, verifyHardware };
}

export function offline(getTransaction) {
  // Standalone benchmark processes only. Fail closed on unexpected socket use.
  Socket.prototype.connect = () => {
    throw Error("Network disabled");
  };
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://api.mainnet.solana.com");
    assert.equal(init.method, "POST");
    const { jsonrpc, id, method, params } = JSON.parse(init.body);
    const reply = (result) => Response.json({ jsonrpc, id, result });
    if (method === "getGenesisHash") {
      assert.deepEqual(params, []);
      return reply(genesisHash);
    }
    if (!getTransaction) {
      assert.equal(method, "getLatestBlockhash");
      assert.deepEqual(params, [{ commitment: "confirmed" }]);
      return reply({ context: { slot }, value: { blockhash: bs58.encode(randomBytes(32)) } });
    }
    assert.equal(method, "getTransaction");
    assert.equal(params.length, 2);
    assert.deepEqual(params[1], {
      commitment: "finalized",
      encoding: "base64",
      maxSupportedTransactionVersion: 0,
    });
    return reply(await getTransaction(params[0]));
  };
}

async function makeReview({ message, challenge }, policy) {
  const seed = randomBytes(32);
  const worker = await createSolanaWorker({ seed, walletPolicy: true, attest: (data) => data });
  seed.fill(0);
  const input = { policy, message, challenge, workerPin: worker.fingerprint, verifyHardware };
  try {
    const response = await reviewSolanaTransaction({
      ...input,
      transport: worker,
      walletPolicy: true,
    });
    return {
      pin: worker.fingerprint,
      review: await createSolanaReview({ ...input, ...response }),
    };
  } finally {
    worker.close();
  }
}

function balances(sol, sender, recipient) {
  const token = (accountIndex, owner, value) => ({
    accountIndex,
    owner,
    mint,
    programId,
    uiTokenAmount: { amount: value, decimals: 6 },
  });
  return sol
    ? {
        preBalances: [3000000, 0, 1],
        postBalances: [1995000, 1000000, 1],
      }
    : {
        preBalances: [3000000, 2039280, 2039280, 1, 1],
        postBalances: [2995000, 2039280, 2039280, 1, 1],
        preTokenBalances: [token(1, sender, amount), token(2, recipient, "0")],
        postTokenBalances: [token(1, sender, "0"), token(2, recipient, amount)],
      };
}

export async function fixture(store, index, complete) {
  const id = "order_" + index,
    sol = index % 2 === 0;
  const signer = randomBytes(32);
  try {
    const sender = bs58.encode(ed25519.getPublicKey(signer));
    const recipient = bs58.encode(ed25519.getPublicKey(randomBytes(32)));
    const { payment, signBy } = await store.create({
      id,
      sender,
      recipient,
      maxFeeLamports: "5000",
      ...(sol ? { asset: "SOL", lamports: amount } : { asset: "USDC", amount }),
    });
    const approval = { id, challenge: payment.challenge, expiresAt: signBy };
    if (!complete) return { id, approval };
    const { pin, review } = await makeReview(payment, {
      sender,
      recipient,
      genesisHash,
      ...(sol
        ? { maxLamports: amount }
        : { kind: "spl-transfer", mint, decimals: 6, maxAmount: amount }),
    });
    approval.expiresAt = review.capsule.evidence.receipt.expiresAt;
    const sig = ed25519.sign(payment.message, signer);
    const wire = Buffer.concat([Buffer.of(1), sig, payment.message]);
    const record = {
      slot: slot + 1,
      version: 0,
      transaction: [wire.toString("base64"), "base64"],
      meta: {
        fee: 5000,
        err: null,
        ...balances(sol, sender, recipient),
        innerInstructions: [],
        loadedAddresses: { writable: [], readonly: [] },
      },
    };
    return {
      id,
      approval,
      proof: { pin, record, input: { id, review, signature: bs58.encode(sig) } },
    };
  } finally {
    signer.fill(0);
  }
}
