import { createHash } from 'node:crypto';
// Domain-separated, readable wallet authorization. Bind both the reviewed request
// and the exact signed transaction; a payment cannot be moved to a different job.
export function checkoutConsentMessage(review, paymentHash) {
  const terms = review.payment.accepts[0];
  return [
    'Qavvi protected checkout authorization',
    `Review: ${review.reviewId}`,
    `Service: ${review.serviceId}`,
    `Request digest: ${review.requestDigest}`,
    `Payment digest: ${paymentHash}`,
    `Recipient: ${terms.payTo}`,
    `Amount (USDC base units): ${terms.amount}`,
    `Network: ${terms.network}`,
    `Expires: ${review.expiresAt}`,
    'Authorize one submission of this request and payment through Qavvi.',
  ].join('\n');
}

/** Produce the readable message for a wallet outside the agent's control.
 * This helper never signs, sends, pays, or retries. */
export function paymentConsentMessage(review, paymentSignature) {
  if (!review?.singleUse || !review.payment || !review.requestDigest || typeof paymentSignature !== 'string' || paymentSignature.length > 16384) throw new Error('A protected payment review and signed payment are required.');
  let payload;
  try { payload = JSON.parse(Buffer.from(paymentSignature, 'base64').toString()); } catch { throw new Error('Invalid payment signature header.'); }
  const transaction = payload.payload?.transaction;
  if (typeof transaction !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(transaction)) throw new Error('Invalid payment transaction.');
  const hash = createHash('sha256').update(Buffer.from(transaction, 'base64')).digest('hex');
  return checkoutConsentMessage(review, hash);
}
