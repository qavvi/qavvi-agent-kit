import test from 'node:test';
import assert from 'node:assert/strict';
import { createProtectedClient } from '../src/protected-client.mjs';
import { createKey, keyFingerprint, identityEvent, sign, hash } from '../src/protection.mjs';
import { signManifest } from '../bin/qavvi-identity.mjs';
const provider=createKey(),agent=createKey(),gateway=createKey();
const id='33333333-3333-3333-3333-333333333333';
const identity={serviceId:id,ownerId:'owner',version:1,revoked:false,fingerprint:keyFingerprint(provider.publicKey),events:[identityEvent(id,'owner',1,provider)]};
const service={id,name:'Example',symbol:'EX',description:'Example',kind:'API',endpoint:'https://example.com/run',docs_url:'https://example.com/docs',method:'POST',price:'0',payout_wallet:'wallet',input_schema:{type:'object'}};service.identity=signManifest(service,provider);
function fixture() {
 let sends=0,mode='valid';
 const client={providerIdentity:async()=>({identity}),inspect:async()=>structuredClone(service),prepare:async(_id,input,method,protection)=>({serviceId:id,input,method,protection,reviewId:id,requestDigest:'digest',destination:service.endpoint,quote:{price:'0'},payment:null,expiresAt:new Date(Date.now()+60000).toISOString(),reviewToken:'token'}),protectedCall:async(review,{requestProof})=>{
  sends++;const output={result:1};
  if(mode==='unsigned')return {output};
  if(mode==='downgraded402')return {paymentRequired:true,data:{review:{}}};
  const response=sign('response',{serviceId:id,requestId:id,requestHash:hash(requestProof),providerFingerprint:identity.fingerprint,outputDigest:hash(output),status:'completed',completedAt:Date.now()},provider);
  return {output,proof:{providerIdentity:identity,request:requestProof,response,gatewayAttestation:sign('gateway-receipt',{requestHash:hash(requestProof),responseHash:hash(response)},gateway)}};
 }};
 const pq=createProtectedClient({client,key:agent,trustStore:{check:async()=>({providerRoot:identity.fingerprint,providerFingerprint:identity.fingerprint})},gatewayFingerprint:keyFingerprint(gateway.publicKey)});
 return {pq,sends:()=>sends,mode:value=>{mode=value;}};
}
test('protected client requires approval and independently verifies its result',async()=>{
 const f=fixture(),review=await f.pq.prepare(id,{text:'hello'});await assert.rejects(f.pq.execute(review));assert.equal(f.sends(),0);
 const result=await f.pq.execute(review,{approved:true});assert.equal(result.output.result,1);
});
test('protected client never accepts unsigned success or a downgraded payment review',async()=>{
 for(const mode of ['unsigned','downgraded402']) {const f=fixture();f.mode(mode);const review=await f.pq.prepare(id,{text:'hello'});await assert.rejects(f.pq.execute(review,{approved:true}));assert.equal(f.sends(),1);}
});
