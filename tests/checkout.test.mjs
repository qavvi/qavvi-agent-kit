import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { paymentConsentMessage } from '../src/checkout.mjs';

test('external wallet message binds the reviewed request and transaction bytes',()=>{
 const review={singleUse:true,reviewId:'one',serviceId:'paid',requestDigest:'request-sha256',expiresAt:'2026-12-06T21:00:00.000Z',payment:{accepts:[{payTo:'recipient',amount:'10000',network:'solana:mainnet'}]}};
 const transaction=Buffer.from('signed transaction');
 const header=Buffer.from(JSON.stringify({payload:{transaction:transaction.toString('base64')}})).toString('base64');
 const message=paymentConsentMessage(review,header);
 assert.equal(message,`Qavvi protected checkout authorization\nReview: one\nService: paid\nRequest digest: request-sha256\nPayment digest: ${createHash('sha256').update(transaction).digest('hex')}\nRecipient: recipient\nAmount (USDC base units): 10000\nNetwork: solana:mainnet\nExpires: 2026-12-06T21:00:00.000Z\nAuthorize one submission of this request and payment through Qavvi.`);
 assert.notEqual(paymentConsentMessage({...review,reviewId:'two'},header),message);
 assert.throws(()=>paymentConsentMessage({...review,singleUse:false},header));
 assert.throws(()=>paymentConsentMessage(review,'not-a-payment'));
});
