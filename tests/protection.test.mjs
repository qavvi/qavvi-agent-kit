import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKey, keyFingerprint, sign, hash, verify, verifyIdentity, identityEvent, createProvider, verifyReceipt } from '../src/protection.mjs';
import { createTrustStore } from '../src/trust-store.mjs';
const provider=createKey(), agent=createKey(), gateway=createKey();
const serviceId='12345678-1234-1234-1234-123456789012', ownerId='owner';
const identity={serviceId,ownerId,version:1,revoked:false,fingerprint:keyFingerprint(provider.publicKey),events:[identityEvent(serviceId,ownerId,1,provider)]};
const pins={providerRoot:keyFingerprint(provider.publicKey),clientFingerprint:keyFingerprint(agent.publicKey),gatewayFingerprint:keyFingerprint(gateway.publicKey)};
function fixture({now=Date.now(),claim,execute,paid=false}={}) {
 const input={text:'Example document'},ids=new Set();let executions=0;
 const payload={serviceId,requestId:'12345678-1234-1234-1234-123456789099',destination:'https://example.com/run',method:'POST',manifestDigest:'manifest',quoteDigest:'quote',paymentDigest:hash(null),requestDigest:'review',inputDigest:hash(input),providerFingerprint:pins.providerRoot,clientFingerprint:pins.clientFingerprint,issuedAt:now,expiresAt:now+60000};
 const request=sign('request',payload,agent);
 const dispatch=sign('dispatch',{requestHash:hash(request),serviceId,issuedAt:now,expiresAt:payload.expiresAt,paymentVerified:false},gateway);
 const run=createProvider({serviceId,endpoint:payload.destination,key:provider,manifestDigest:'manifest',quoteDigest:'quote',gatewayFingerprint:pins.gatewayFingerprint,paid,claim:claim || (async({requestId})=>{if(ids.has(requestId))return false;ids.add(requestId);return true;}),execute:execute || (async x=>{executions++;return {length:x.text.length};})});
 return {request,dispatch,input,run,executions:()=>executions};
}
test('ML-DSA rejects tampering, cross-purpose reuse, wrong pins and malformed encodings',()=>{
 const envelope=sign('request',{price:'0.01'},agent);
 assert.equal(verify(envelope,'request',pins.clientFingerprint),true);
 for(const e of [{...envelope,payload:{price:'1'}},{...envelope,signature:envelope.signature+'='},{...envelope,publicKey:'not-base64'}])assert.equal(verify(e,'request',pins.clientFingerprint),false);
 assert.equal(verify(envelope,'response',pins.clientFingerprint),false);assert.equal(verify(envelope,'request',pins.providerRoot),false);assert.equal(verify(envelope,'request'),false);
});
test('rotation requires both keys, immutable root and consecutive versions',()=>{
 const next=createKey(),event=identityEvent(serviceId,ownerId,2,next,provider);
 const rotated={...identity,version:2,fingerprint:keyFingerprint(next.publicKey),events:[...identity.events,event]};
 assert.equal(verifyIdentity(rotated,pins.providerRoot),rotated.fingerprint);
 assert.throws(()=>verifyIdentity({...rotated,events:[identity.events[0],{...event,previous:event.next}]},pins.providerRoot));
 assert.throws(()=>verifyIdentity(rotated,keyFingerprint(next.publicKey)));
 assert.throws(()=>verifyIdentity({...rotated,revoked:true},pins.providerRoot));
});
test('persistent trust rejects replacement, downgrade and remembered revocation',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'qavvi-trust-'));
 try{
  const store=createTrustStore(join(dir,'trust.json'));await assert.rejects(store.check(identity));await store.pin(serviceId,pins.providerRoot);await store.check(identity);
  await assert.rejects(store.pin(serviceId,pins.providerRoot));
  const next=createKey(),rotated={...identity,version:2,fingerprint:keyFingerprint(next.publicKey),events:[...identity.events,identityEvent(serviceId,ownerId,2,next,provider)]};
  await store.check(rotated);await assert.rejects(createTrustStore(join(dir,'trust.json')).check(identity),/rollback/);
  await assert.rejects(store.check({...rotated,revoked:true}),/revoked/);await assert.rejects(store.check(rotated),/revoked/);
 }finally{await rm(dir,{recursive:true,force:true});}
});
test('provider accepts one concurrent dispatch and returns independently verifiable evidence',async()=>{
 const f=fixture();const results=await Promise.allSettled(Array.from({length:8},()=>f.run(f)));assert.equal(results.filter(x=>x.status==='fulfilled').length,1);assert.equal(f.executions(),1);
 const result=results.find(x=>x.status==='fulfilled').value;
 const bundle={providerIdentity:identity,request:f.request,response:result.response,gatewayAttestation:sign('gateway-receipt',{requestHash:hash(f.request),responseHash:hash(result.response)},gateway)};
 assert.equal(verifyReceipt(bundle,{...pins,input:f.input,output:result.output}).valid,true);
 assert.throws(()=>verifyReceipt(bundle,{...pins,output:{length:999}}));
 assert.throws(()=>verifyReceipt({...bundle,request:sign('request',{...f.request.payload,requestId:'different'},agent)},pins));
});
test('provider fails closed on changed input, missing gateway proof, unpaid protected dispatch and expired requests',async()=>{
 const f=fixture();await assert.rejects(f.run({...f,input:{text:'changed'}}));await assert.rejects(f.run({...f,dispatch:null}));assert.equal(f.executions(),0);
 const paid=fixture({paid:true});await assert.rejects(paid.run(paid),/payment/);
 const expired=fixture({now:Date.now()-120000});await assert.rejects(expired.run(expired),/expired/);
});
test('replay store outage prevents execution and execution failure does not reopen claims',async()=>{
 const down=fixture({claim:async()=>{throw new Error('database unavailable');}});await assert.rejects(down.run(down));assert.equal(down.executions(),0);
 const fails=fixture({execute:async()=>{throw new Error('upstream failed');}});await assert.rejects(fails.run(fails),/upstream/);await assert.rejects(fails.run(fails),/consumed/);
});
