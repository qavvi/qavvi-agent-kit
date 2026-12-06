import test from 'node:test';
import assert from 'node:assert/strict';
import { createClient } from '../src/client.mjs';

test('rejects insecure remote URLs and credentials', () => {
  for (const baseUrl of ['http://example.com', 'https://user:secret@example.com', 'file://localhost/tmp']) {
    assert.throws(() => createClient({ baseUrl }));
  }
});
test('discovery encodes query and retains discovery-only results', async () => {
  const client = createClient({ fetchImpl: async (url, options) => {
    assert.equal(url.searchParams.get('q'), 'data & tools');
    assert.equal(url.searchParams.get('scope'), 'all');
    assert.equal(options.redirect, 'error');
    return Response.json({ services: [{ callable: false }] });
  }});
  assert.equal((await client.search('data & tools', 'all')).services[0].callable, false);
});
test('402 is returned without signing or retrying', async () => {
  let calls = 0;
  const client = createClient({ fetchImpl: async (_url, options) => {
    calls++;
    assert.equal(options.headers['PAYMENT-SIGNATURE'], undefined);
    assert.deepEqual(JSON.parse(options.body), { input: { city: 'LA' }, method: 'POST',reviewToken:'review',approved:true });
    return Response.json({ error: 'Payment required' }, { status: 402, headers: { 'payment-required': 'challenge' } });
  }});
  const result = await client.call('weather', { city: 'LA' },'POST',{reviewToken:'review',approved:true});
  assert.equal(result.automaticallyPaid, false);
  assert.equal(result.challenge, 'challenge');
  assert.equal(calls, 1);
});
test('HTML error does not cause an opaque JSON parsing error', async () => {
  const client = createClient({ fetchImpl: async () => new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }) });
  await assert.rejects(client.search('test'), /without JSON/);
});
test('provider errors do not leak response contents or retry', async () => {
  let calls = 0;
  const client = createClient({ fetchImpl: async () => { calls++; return Response.json({ secret: 'sensitive' }, { status: 500 }); } });
  await assert.rejects(client.call('id', {},'POST',{reviewToken:'review',approved:true}), { message: 'Gateway request failed (HTTP 500).' });
  assert.equal(calls, 1);
});

test('low-level calls require a review and explicit approval before network access',()=>{
 let calls=0;const client=createClient({fetchImpl:async()=>{calls++;return Response.json({});}});
 assert.throws(()=>client.call('scope',{}),/explicitly approve/);
 assert.throws(()=>client.call('scope',{},'POST',{reviewToken:'review',approved:false}),/explicitly approve/);assert.equal(calls,0);
});

test('paid submission needs both wallet authorizations and preserves the exact reviewed request', async()=>{
 let calls=0;
 const review={serviceId:'paid',input:{document:'example'},method:'POST',reviewToken:'bound',singleUse:true,payment:{accepts:[]},expiresAt:new Date(Date.now()+60000).toISOString()};
 const authorization={wallet:'payer',signature:'signed-consent'};
 const client=createClient({fetchImpl:async(url,options)=>{calls++;assert.equal(url.pathname,'/api/v1/services/paid/call');assert.equal(options.headers['payment-signature'],'signed-payment');assert.deepEqual(JSON.parse(options.body),{input:review.input,method:'POST',reviewToken:'bound',approved:true,checkoutAuthorization:authorization});return Response.json({checkoutReceipt:{state:'completed'}});}});
 for(const options of [{},{approved:true,paymentSignature:'signed-payment'},{approved:false,paymentSignature:'signed-payment',checkoutAuthorization:authorization}])assert.throws(()=>client.pay(review,options),/both wallet signatures/);
 assert.equal(calls,0);
 assert.throws(()=>client.pay({...review,expiresAt:'2000-01-01'},{approved:true,paymentSignature:'signed-payment',checkoutAuthorization:authorization}),/expired/);
 assert.equal((await client.pay(review,{approved:true,paymentSignature:'signed-payment',checkoutAuthorization:authorization})).checkoutReceipt.state,'completed');assert.equal(calls,1);
});

test('cancellation and status use the review capability without exposing it in URLs',async()=>{
 const paths=[];const client=createClient({fetchImpl:async(url,options)=>{paths.push(url.pathname);assert.equal(url.search,'');assert.deepEqual(JSON.parse(options.body),{reviewToken:'private-review'});return Response.json({state:'revoked'});}});
 assert.equal((await client.revoke('private-review')).state,'revoked');await client.reviewStatus('private-review');
 assert.deepEqual(paths,['/api/v1/reviews/revoke','/api/v1/reviews/status']);
});
