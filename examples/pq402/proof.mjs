import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import {
  NETWORK_MAINNET_BRIDGE as bridge,
  ML_DSA65_PUBLIC_KEY_LEN,
  bytesToBase64,
  paymentRecipients,
  orderFromTerms,
  SUBMIT_REVIEWED,
  qavviReviewChallenge,
  qavviPolicyHash,
  verifyBridgeAuthorization,
  verifyQavviReviewBinding,
} from "@pq402xyz/sdk";
import {
  inspectPQ402Wire,
  inspectUnsignedPQ402Wire,
} from "../../src/capsules/pq402-wire.js";
import { createTransferMessage } from "../../src/capsules/transfer.js";
import { createMainnetUsdcPayment } from "../../src/capsules/usdc.js";
import { paymentTerms } from "../../src/capsules/payment-terms.js";
import { usdcTerms } from "../../src/capsules/usdc-terms.js";
import { paymentTrust } from "../../src/capsules/payment-trust.js";
import { verifySolanaReview } from "../../src/capsules/review.js";

function check(ok, message) {
  if (!ok) throw Error(message);
}

// Only a merchant's own configuration can select Bridge. Never infer it from
// the receipt, network availability, or a failed native transaction.
export function assertBridgeAllowed(mode, requireNativeMainnet = false) {
  check(
    mode === bridge && requireNativeMainnet === false,
    "Native mainnet signing unavailable. No Bridge fallback.",
  );
}

function termsMatch(fields, expected) {
  assertBridgeAllowed(expected.network, expected.requireNativeMainnet);
  const url = new URL(expected.resource);
  check(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.href === expected.resource,
    "Invalid merchant URL.",
  );
  check(
    expected.order === undefined ||
      (typeof expected.order === "string" &&
        /^[0-9a-f]{64}$/.test(expected.order)),
    "Invalid order.",
  );
  for (const key of [
    "network",
    "resource",
    "asset",
    "amount",
    "payTo",
    "splits",
    "order",
  ])
    check(
      isDeepStrictEqual(fields[key], expected[key]),
      "Unexpected payment " + key + ".",
    );
}

function checkOffer(terms, expected) {
  const key = expected.receiptKey;
  check(
    key instanceof Uint8Array &&
      key.length === ML_DSA65_PUBLIC_KEY_LEN &&
      terms.extra?.receiptPublicKey === bytesToBase64(key),
    "Untrusted facilitator key.",
  );
  check(
    terms.extra?.submit === SUBMIT_REVIEWED,
    "Expected a reviewed client payment.",
  );
  const { payTo, splits } = paymentRecipients(terms);
  termsMatch(
    {
      network: terms.network,
      asset: terms.asset,
      amount: terms.amount,
      payTo,
      splits,
      order: orderFromTerms(terms),
      resource: expected.resource,
    },
    expected,
  );
}

function wireTerms(expected, authorizationHash) {
  const {
    payer,
    payTo,
    asset,
    amount,
    splits,
    recentBlockhash,
    computeUnitPrice,
  } = expected;
  return {
    payer,
    payTo,
    asset,
    amount,
    recentBlockhash,
    authorizationHash,
    ...(splits !== undefined && { splits }),
    ...(computeUnitPrice !== undefined && { computeUnitPrice }),
  };
}

function shares(expected) {
  return (
    expected.splits ?? [{ payTo: expected.payTo, amount: expected.amount }]
  );
}

// Reconstruct exactly the v0 transfer that Capsules reviews for each share.
// This is distinct from the full legacy Bridge transaction checked locally.
function projection(
  { payer: sender, recentBlockhash, asset },
  { payTo: recipient, amount },
  challenge,
) {
  const parties = { sender, recipient, recentBlockhash };
  if (asset === "SOL") {
    const message = createTransferMessage({
      ...parties,
      lamports: amount,
      format: "v0",
    });
    return paymentTerms(message, challenge, sender, recipient, amount);
  }
  check(asset === "USDC", "Unsupported asset.");
  const message = createMainnetUsdcPayment({ ...parties, amount });
  return usdcTerms(message, challenge, sender, recipient, amount);
}

function checkAuthorization(authorization, expected, at) {
  const { authorizationKey } = expected;
  check(
    authorizationKey instanceof Uint8Array &&
      authorizationKey.length === ML_DSA65_PUBLIC_KEY_LEN &&
      bytesToBase64(authorizationKey) === authorization.publicKey,
    "Untrusted authorization key.",
  );
  check(
    verifyBridgeAuthorization(authorization, { at }).valid,
    "Invalid or expired authorization.",
  );
  termsMatch(authorization.fields, expected);
}

async function checkReviews(evidence, expected, challenge, softwarePin) {
  const hardware = softwarePin === undefined;
  const trust = hardware ? paymentTrust() : { workerPin: softwarePin };
  const recipients = shares(expected);
  const reviews = expected.splits ? evidence.reviews : [evidence];
  check(
    evidence.challenge === challenge &&
      (!expected.splits || evidence.version === "pq402-qavvi-reviews-v1") &&
      Array.isArray(reviews) &&
      reviews.length === recipients.length,
    "Incomplete Capsule evidence.",
  );
  const verified = [];
  for (const [index, share] of recipients.entries()) {
    const { message, policy } = projection(expected, share, challenge);
    const review = reviews[index];
    check(
      review.challenge === challenge &&
        isDeepStrictEqual(review.policy, policy),
      "Review terms differ.",
    );
    const result = await verifySolanaReview({
      review,
      ...trust,
      candidate: message,
    });
    check(
      result.matches && result.verified.hardwareVerified === hardware,
      "Wrong review or trust mode.",
    );
    verified.push(result.verified);
  }
  return verified;
}

async function merchant(proof, expected, softwarePin) {
  const { signedTransaction, receipt, authorization, evidence } = proof;
  const { receiptKey } = expected;
  check(
    receiptKey instanceof Uint8Array &&
      receiptKey.length === ML_DSA65_PUBLIC_KEY_LEN,
    "Pin a receipt key.",
  );
  const record = receipt.fields;
  const at = Date.parse(record.settledAt);
  check(
    Number.isFinite(at) &&
      new Date(at).toISOString() === record.settledAt &&
      at <= Date.now(),
    "Invalid receipt time.",
  );
  checkAuthorization(authorization, expected, at);
  termsMatch(record, expected);
  const wire = inspectPQ402Wire(
    signedTransaction,
    wireTerms(expected, authorization.hash),
  );
  check(
    record.mode === bridge &&
      record.payer === wire.payer &&
      record.transaction === wire.signature &&
      record.messageSha256 === wire.messageSha256 &&
      record.messageBlake3 === wire.messageBlake3,
    "Receipt does not name the signed message.",
  );
  const result = verifyQavviReviewBinding({
    evidence,
    receipt,
    authorization,
    receiptKey,
    transaction: signedTransaction,
  });
  check(
    result.valid &&
      result.challengeChecked &&
      result.verdict &&
      result.transactionChecked &&
      result.transactionDigest === wire.transactionDigest,
    "Unverified PQ402 binding.",
  );
  const reviews = await checkReviews(
    evidence,
    expected,
    qavviReviewChallenge(authorization.fields),
    softwarePin,
  );
  check(
    reviews.every((r) => r.issuedAt <= at && at < r.expiresAt),
    "Receipt outside review window.",
  );
  return Object.freeze({
    network: bridge,
    transactionSigner: "Ed25519",
    postQuantumTransaction: false,
    authorization: "ML-DSA-65",
    receipt: "ML-DSA-65",
    verifiedReviews: reviews.length,
    hardwareVerified: softwarePin === undefined,
    exactWireVerified: true,
    messageSha256: wire.messageSha256,
    settlementVerified: false,
    finalityVerified: false,
    authorizesCredit: false,
    authorizesSigning: false,
  });
}

// Supply keys and invoice data independently. No verifier, pin, or endpoint
// from the payer's disclosure is ever used to select the hardware identity.
export function verifyMerchantProof(proof, expected) {
  return merchant(structuredClone(proof), structuredClone(expected));
}

export function verifySoftwareExample(proof, expected, pin) {
  check(
    typeof pin === "string" && /^[a-f0-9]{64}$/.test(pin),
    "Missing test worker pin.",
  );
  return merchant(structuredClone(proof), structuredClone(expected), pin);
}

// One instance per purchase. The SDK calls review before signing the
// authorization, and beforeSign before passing any bytes to the wallet.
export function bridgeHooks({
  invoice,
  reviewShare,
  budget,
  operationId,
  baseFeeLamports,
  softwarePin,
}) {
  const expected = structuredClone(invoice);
  assertBridgeAllowed(expected.network, expected.requireNativeMainnet);
  check(
    typeof baseFeeLamports === "string" &&
      /^[1-9][0-9]{0,19}$/.test(baseFeeLamports),
    "Missing fee bound.",
  );
  let stage = "new",
    evidence,
    reservation;
  return {
    async review(request) {
      check(stage === "new", "Start a new review.");
      stage = "reviewing";
      const {
        fields,
        challenge,
        transaction,
        url,
        payer,
        recentBlockhash,
        terms,
      } = structuredClone(request);
      checkOffer(terms, expected);
      termsMatch(fields, expected);
      const wire = inspectUnsignedPQ402Wire(
        transaction,
        wireTerms(expected, "0".repeat(64)),
      );
      check(
        fields.transactionDigest === wire.transactionDigest &&
          challenge === qavviReviewChallenge(fields) &&
          url === expected.resource &&
          payer === wire.payer &&
          recentBlockhash === wire.recentBlockhash &&
          fields.payerPublicKey === bytesToBase64(expected.authorizationKey),
        "Unexpected draft.",
      );
      const reviews = [];
      for (const share of shares(expected)) {
        const { message, policy } = projection(expected, share, challenge);
        reviews.push(
          structuredClone(await reviewShare({ message, policy, challenge })),
        );
      }
      evidence = expected.splits
        ? { version: "pq402-qavvi-reviews-v1", challenge, reviews }
        : reviews[0];
      const verified = await checkReviews(
        evidence,
        expected,
        challenge,
        softwarePin,
      );
      const ids = verified.map((r) => r.reviewId);
      const verdictId =
        ids.length === 1
          ? ids[0]
          : createHash("sha256")
              .update("pq402-qavvi-verdict-v1\0")
              .update(JSON.stringify(ids))
              .digest("hex");
      const verdict = {
        verdictId,
        policyHash: qavviPolicyHash(expected),
        txDigest: wire.transactionDigest,
        reviewedAt: new Date(
          Math.max(...verified.map((r) => r.issuedAt)),
        ).toISOString(),
      };
      check(
        verified.every((r) => r.expiresAt > Date.now()),
        "Expired review.",
      );
      stage = "reviewed";
      return { evidence: structuredClone(evidence), verdict };
    },
    async beforeSign(request) {
      check(stage === "reviewed", "Missing or consumed review.");
      stage = "checking";
      const { transaction, authorization, payer, recentBlockhash, url, terms } =
        structuredClone(request);
      checkOffer(terms, expected);
      const wire = inspectUnsignedPQ402Wire(
        transaction,
        wireTerms(expected, authorization.hash),
      );
      check(
        url === expected.resource &&
          payer === wire.payer &&
          recentBlockhash === wire.recentBlockhash,
        "Signing context changed.",
      );
      const bound = verifyQavviReviewBinding({
        authorization,
        evidence,
        transaction,
      });
      check(
        bound.valid &&
          bound.transactionChecked &&
          bound.verdict &&
          bound.challengeChecked &&
          wire.transactionDigest === bound.transactionDigest,
        "Unverified authorization binding.",
      );
      const reviews = await checkReviews(
        evidence,
        expected,
        qavviReviewChallenge(authorization.fields),
        softwarePin,
      );
      const at = Date.now();
      checkAuthorization(authorization, expected, at);
      check(
        reviews.every((r) => r.issuedAt <= at && at < r.expiresAt),
        "Expired or premature review.",
      );
      reservation = budget.reserve({
        operationId,
        binding: authorization.hash,
        origin: new URL(url).origin,
        payees: shares(expected).map((s) => s.payTo),
        asset: expected.asset,
        amount: expected.amount,
        maxFeeLamports: String(
          BigInt(baseFeeLamports) + BigInt(wire.priorityFeeLamports),
        ),
      });
      check(
        reservation?.state === "reserved" &&
          reservation.binding === authorization.hash,
        "Reservation failed.",
      );
      // SQLite can wait on a competing writer. Keep the debit even if the
      // signature window closed during the reservation.
      const after = Date.now();
      check(
        after >= at &&
          after < Date.parse(authorization.fields.expiresAt) &&
          reviews.every((r) => after < r.expiresAt),
        "Signing window closed during reservation.",
      );
      stage = "reserved";
    },
    disclosure() {
      check(stage === "reserved", "Missing reservation.");
      return structuredClone({ evidence, reservation });
    },
  };
}
