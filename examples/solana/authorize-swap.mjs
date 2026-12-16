// Experimental devnet integration. Importing this file does nothing.
// The Vector PDA already owns funded WSOL and USDC token accounts. The
// connected Wallet Standard account only pays the fee. No setup or sends.
import bs58 from "bs58";
import { devnetRpc, genesis } from "../../src/capsules/devnet-rpc.js";
import { capsuleHttpTransport } from "../../src/capsules/http.js";
import {
  authorizeDevnetPqSwap,
  deriveDevnetVector,
  inspectDevnetPqSwap,
  verifyDevnetPqSwap,
} from "../../src/capsules/pq-swap.js";
import {
  assertFreshDevnetQuote,
  quoteDevnetSwap,
} from "../../src/capsules/quote.js";
import { createSolanaReview } from "../../src/capsules/review.js";
import { reviewSolanaTransaction } from "../../src/capsules/solana.js";
import { createTdxVerifier } from "../../src/capsules/tdx-verify.js";

const workerPin =
  "eacac8db5f10a43e95c1f9dd3a399b934e0aa57cfc6ccdbd9877c537599e7bc3";
const chain = "solana:devnet";
const feature = "solana:signTransaction";
const maxFeeLamports = 10_000;

function requireValue(ok, message) {
  if (!ok) throw Error(message);
}

// Check the exact connected account again after each consent boundary.
// A wallet that only supports legacy and v0 cannot sign a V1 transaction.
function selectPayer(wallet, account) {
  const address = account?.address;
  const signer = wallet?.features?.[feature];
  const sign = signer?.signTransaction;
  function check() {
    requireValue(
      wallet?.version === "1.0.0" &&
        account &&
        wallet.accounts.includes(account) &&
        account.address === address &&
        bs58.encode(account.publicKey) === address &&
        wallet.chains.includes(chain) &&
        account.chains.includes(chain) &&
        account.features.includes(feature) &&
        wallet.features[feature] === signer &&
        signer?.version === "1.0.0" &&
        signer.supportedTransactionVersions.includes(1) &&
        typeof sign === "function" &&
        signer.signTransaction === sign,
      "Select a connected devnet fee payer with V1 sign-only support.",
    );
  }
  check();
  return {
    address,
    check,
    sign: (transaction) => {
      check();
      return sign.call(signer, { account, chain, transaction });
    },
  };
}

// Preserve the fee-relevant V1 header, account keys, instruction lengths
// and zero priority fee. Never disclose a usable ML-DSA authorization to RPC.
async function checkFee(message, minContextSlot, validUntil) {
  requireValue(
    message.length === 3048 && message[0] === 129,
    "Unexpected V1 layout.",
  );
  const redacted = message.slice();
  // The 2,420-byte signature precedes the 47-byte Passthrough payload.
  redacted.fill(0, -47 - 2420, -47);
  const rpc = (method, params) => devnetRpc(globalThis.fetch, method, params);
  requireValue(
    (await rpc("getGenesisHash", [])) === genesis,
    "Expected devnet.",
  );
  const { context, value } = await rpc("getFeeForMessage", [
    btoa(String.fromCharCode(...redacted)),
    { commitment: "confirmed", minContextSlot },
  ]);
  requireValue(
    Number.isSafeInteger(context?.slot) &&
      context.slot >= minContextSlot &&
      context.slot < validUntil &&
      Number.isSafeInteger(value) &&
      value > 0 &&
      value <= maxFeeLamports,
    "Expired authorization or network fee outside the approved limit.",
  );
  return context.slot;
}

/**
 * Invoke from the user's swap action. Use a trusted devnet connection and
 * an app-owned durable challenge store with issue() and atomic consume().
 * Supply pinned measurements from docs/tdx for the worker above. Browser
 * callers supply loadCollateral for Intel-signed collateral.
 *
 * amountIn is a raw WSOL string such as "500000" (0.0005 WSOL).
 * Optional targetAmountOut sets a minimum in raw test USDC, e.g. "1800"
 * for 0.0018 USDC. A higher slippage floor still takes precedence.
 * signMlDsa(payload) signs locally with the registered Vector key and
 * returns only a 2,420-byte signature. Never export the private key.
 * Both confirmation callbacks must display their terms and return true.
 */
export async function prepareDevnetVectorSwap({
  connection,
  wallet,
  account,
  publicKey,
  signMlDsa,
  amountIn,
  targetAmountOut,
  store,
  measurements,
  loadCollateral,
  confirmDisclosure,
  confirmSwap,
}) {
  const payer = selectPayer(wallet, account);
  requireValue(
    [
      signMlDsa,
      store?.issue,
      store?.consume,
      confirmDisclosure,
      confirmSwap,
    ].every((fn) => typeof fn === "function"),
    "Missing signer, challenge store or confirmation handler.",
  );
  requireValue(
    typeof amountIn === "string" &&
      /^[1-9][0-9]{0,6}$/.test(amountIn) &&
      BigInt(amountIn) <= 1000000n,
    "This example caps each swap at 0.001 WSOL.",
  );
  const key = Uint8Array.from(publicKey);
  const sender = deriveDevnetVector(key);
  const verifyHardware = createTdxVerifier({ measurements, loadCollateral });
  requireValue(
    (await confirmDisclosure(
      Object.freeze({
        chain,
        authority: sender,
        feePayer: payer.address,
        rpc: "Devnet RPC sees accounts and swap terms for fee estimation, then the transaction ID for verification.",
        review:
          "The TDX worker decrypts the inner swap for review. Submitted swaps are public.",
      }),
    )) === true,
    "Devnet disclosure declined.",
  );

  const quote = await quoteDevnetSwap({
    connection,
    sender,
    amountIn,
    targetAmountOut,
    slippageBps: 50,
    expectedFeeRatePpm: 2500,
    pool: "GoZmddUBTdiyRoGZSfxwX8p5ZNoVhDo42YN996JdDwoi",
    ammConfig: "5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy",
    inputMint: "So11111111111111111111111111111111111111112",
    inputDecimals: 9,
    outputMint: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
    outputDecimals: 6,
  });

  // The hardware evidence binds the exact inner swap to this fresh challenge.
  const challenge = await store.issue();
  const context = {
    challenge,
    workerPin,
    verifyHardware,
    message: quote.message,
    policy: quote.policy,
  };
  const disclosure = await reviewSolanaTransaction({
    ...context,
    walletPolicy: true,
    transport: capsuleHttpTransport({
      url: "https://qavvi.xyz/api/solana/v1/tdx",
    }),
  });
  const review = await createSolanaReview({ ...context, ...disclosure });
  const hardwareReview = {
    review,
    workerPin,
    verifyHardware,
    expectedChallenge: challenge,
  };
  const { message, proof, expiresAt } = await authorizeDevnetPqSwap({
    ...hardwareReview,
    quote,
    connection,
    publicKey: key,
    feePayer: payer.address,
    confirm(terms) {
      payer.check();
      return confirmSwap(
        Object.freeze({
          ...terms,
          expectedAmountOut: quote.expectedAmountOut,
          poolFeeIn: quote.feeAmount,
          slippageBps: quote.slippageBps,
          maxFeeLamports,
        }),
      );
    },
    consume(nonce, deadline) {
      payer.check();
      return nonce === challenge && store.consume(nonce, deadline);
    },
    sign(payload) {
      payer.check();
      return signMlDsa(payload);
    },
  });

  // Require a fresh price, blockhash, fee and slot on both sides of the
  // wallet prompt. V1 reserves its trailing 64 bytes for the payer signature.
  async function preflight(slot) {
    await assertFreshDevnetQuote(quote, connection);
    const current = await checkFee(message, slot, proof.validUntil);
    requireValue(Date.now() < expiresAt, "Swap review expired.");
    payer.check();
    return current;
  }
  const unsigned = new Uint8Array(message.length + 64);
  unsigned.set(message);
  const slot = await preflight(quote.blockSlot);
  const results = await payer.sign(unsigned);
  requireValue(
    Array.isArray(results) &&
      results.length === 1 &&
      results[0]?.signedTransaction instanceof Uint8Array &&
      results[0].signedTransaction.length === unsigned.length,
    "Expected one signed V1 swap.",
  );
  const signedTransaction = Uint8Array.from(results[0].signedTransaction);
  const { signature, validUntil } = inspectDevnetPqSwap({
    proof,
    signedTransaction,
  });
  await preflight(slot);

  // The host app controls release of these exact bytes. Never log them or
  // automatically request a replacement if the submit result is uncertain.
  // After submission, retry only verifySettlement() on QAVVI_NOT_FINALIZED.
  return Object.freeze({
    signature,
    validUntil,
    expiresAt,
    signedTransaction: signedTransaction.slice(),
    proof: structuredClone(proof),
    verifySettlement: () =>
      verifyDevnetPqSwap({ proof, signedTransaction, hardwareReview }),
  });
}
