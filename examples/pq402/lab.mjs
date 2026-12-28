// Local counterparties with disposable keys. No RPC writer or wallet import.
// Hardware mode sends only encrypted, synthetic review terms to Qavvi.
import { randomBytes } from "node:crypto";
import { ed25519 } from "@noble/curves/ed25519.js";
import {
  NETWORK_MAINNET_BRIDGE as bridge,
  PAY_TO_SPLITS,
  SCHEME_EXACT,
  SCHEME_EXACT_SPLIT,
  SUBMIT_REVIEWED,
  base58Encode,
  bytesToBase64,
  digestBridgeTransaction,
  generateMlDsa65Keypair,
  prepareBridgePayment,
  signDeliveryReceipt,
  splitAmounts,
} from "@pq402xyz/sdk";
import {
  createOneTimeWorker,
  closeOneTimeWorker,
} from "../../shared/sealed.js";
import {
  createSolanaWorker,
  reviewSolanaTransaction,
} from "../../src/capsules/solana.js";
import { createSolanaReview } from "../../src/capsules/review.js";
import { reviewMainnetPayment } from "../../src/capsules/payment.js";
import { reviewMainnetUsdcPayment } from "../../src/capsules/usdc.js";
import { openBudget } from "./budget.mjs";
import { bridgeHooks, assertBridgeAllowed } from "./proof.mjs";

async function hardwareShare({ message, policy, challenge }) {
  const { sender, recipient } = policy;
  const common = { message, sender, recipient, challenge };
  const guard =
    policy.kind === "spl-transfer"
      ? await reviewMainnetUsdcPayment({ ...common, amount: policy.maxAmount })
      : await reviewMainnetPayment({ ...common, lamports: policy.maxLamports });
  return guard.review;
}

async function softwareReviewer() {
  const seed = randomBytes(32);
  const identity = await createOneTimeWorker(seed);
  const workerPin = identity.fingerprint;
  closeOneTimeWorker(identity);
  return {
    softwarePin: workerPin,
    async reviewShare({ message, policy, challenge }) {
      const transport = await createSolanaWorker({ seed, policy });
      try {
        const config = { message, policy, challenge, workerPin };
        const reply = await reviewSolanaTransaction({ ...config, transport });
        return await createSolanaReview({ ...config, ...reply });
      } finally {
        transport.close();
      }
    },
  };
}

function address() {
  return base58Encode(ed25519.keygen().publicKey);
}

export async function runLab({
  asset = "SOL",
  split = false,
  hardware = false,
  network = bridge,
  requireNativeMainnet = false,
  perCall = "10000",
  feeLimit = "6000",
  onWallet = () => {},
  beforeCheck = (req) => req,
  onReceipt = (fields) => fields,
} = {}) {
  assertBridgeAllowed(network, requireNativeMainnet);
  const payerKey = ed25519.keygen();
  const payer = base58Encode(payerKey.publicKey);
  const payTo = address();
  const amount = asset === "SOL" ? "10000" : "1501";
  const splits = split
    ? splitAmounts(amount, [
        { payTo, bps: 7000 },
        { payTo: address(), bps: 3000 },
      ])
    : undefined;
  const payees = splits?.map((s) => s.payTo) ?? [payTo];
  const resource =
    "https://merchant.example/request/" + randomBytes(12).toString("hex");
  const recentBlockhash = base58Encode(randomBytes(32));
  const facilitator = generateMlDsa65Keypair();
  const authorizationKey = generateMlDsa65Keypair();
  const receiptPublicKey = bytesToBase64(facilitator.publicKey);
  const invoice = {
    network,
    requireNativeMainnet,
    resource,
    payer,
    payTo,
    amount,
    asset,
    ...(split && { splits }),
    recentBlockhash,
    computeUnitPrice: 10000n,
    receiptKey: facilitator.publicKey,
    authorizationKey: authorizationKey.publicKey,
  };
  const offer = {
    scheme: split ? SCHEME_EXACT_SPLIT : SCHEME_EXACT,
    network,
    asset,
    amount,
    payTo: split ? PAY_TO_SPLITS : payTo,
    extra: {
      receiptPublicKey,
      submit: SUBMIT_REVIEWED,
      ...(split && { splits }),
    },
  };
  const response = Response.json(
    { x402Version: 2, resource: { url: resource }, accepts: [offer] },
    { status: 402 },
  );
  const reviewer = hardware
    ? { reviewShare: hardwareShare }
    : await softwareReviewer();
  const budget = openBudget({
    path: ":memory:",
    policy: {
      origins: [new URL(resource).origin],
      payees,
      limits: { [asset]: { perCall, daily: "50000" } },
      maxFeeLamports: feeLimit,
    },
  });
  try {
    const hooks = bridgeHooks({
      invoice,
      budget,
      operationId: "test_purchase",
      baseFeeLamports: "5000",
      ...reviewer,
    });
    const payment = await prepareBridgePayment(resource, response, {
      api: "https://facilitator.example",
      fetch: async (url) => {
        if (String(url) !== "https://facilitator.example/status")
          throw Error("Unexpected network request.");
        return Response.json({
          modes: [bridge],
          receiptPublicKey,
          replayProtection: { ready: true },
        });
      },
      rpc: {
        async assertMainnet() {},
        async getLatestBlockhash() {
          return { blockhash: recentBlockhash, lastValidBlockHeight: 5000 };
        },
      },
      wallet: {
        address: payer,
        async signTransaction(bytes) {
          onWallet();
          const out = Uint8Array.from(bytes);
          out.set(ed25519.sign(out.subarray(65), payerKey.secretKey), 1);
          return out;
        },
      },
      authorizationKey,
      maxLamports: 10000n,
      maxUsdc: 2000n,
      computeUnitPrice: invoice.computeUnitPrice,
      review: hooks.review,
      beforeSign: (req) => hooks.beforeSign(beforeCheck(req)),
    });
    const { signedTransaction, transaction } = payment;
    const authorization = payment.payload.payload.authorization;
    const { qavviCapsuleReview, qavviVerdict } = authorization.fields;
    const { transactionDigest, messageSha256, messageBlake3 } =
      digestBridgeTransaction(signedTransaction);
    const receipt = signDeliveryReceipt(
      onReceipt({
        mode: bridge,
        network,
        transaction,
        payer,
        payTo,
        asset,
        amount,
        resource,
        ...(split && { splits }),
        settledAt: new Date().toISOString(),
        authorizationHash: authorization.hash,
        qavviCapsuleReview,
        qavviVerdict,
        transactionDigest,
        messageSha256,
        messageBlake3,
      }),
      facilitator,
    );
    const { evidence, reservation } = hooks.disclosure();
    return {
      proof: { signedTransaction, authorization, receipt, evidence },
      invoice,
      reservation,
      softwarePin: reviewer.softwarePin,
    };
  } finally {
    payerKey.secretKey.fill(0);
    authorizationKey.secretKey.fill(0);
    facilitator.secretKey.fill(0);
    budget.close();
  }
}
