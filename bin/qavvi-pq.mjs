#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises';
import { createClient, createProtectedClient, createTrustStore, createKey, keyFingerprint, identityEvent, verifyReceipt } from '../src/index.mjs';
const [command,...args]=process.argv.slice(2);
const load=async path=>JSON.parse(await readFile(path,'utf8'));
const save=(path,data)=>writeFile(path,JSON.stringify(data,null,2),{flag:'wx',mode:0o600});
const client=createClient();
async function identityRequest(id,suffix,body) {
  if(!process.env.QAVVI_ACCESS_TOKEN)throw new Error('Set QAVVI_ACCESS_TOKEN from your provider account.');
  const url=new URL(`/api/v1/services/${encodeURIComponent(id)}/provider-identity${suffix}`,process.env.QAVVI_URL || 'https://qavvi.xyz');
  const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),headers:{'Content-Type':'application/json',Authorization:`Bearer ${process.env.QAVVI_ACCESS_TOKEN}`},body:JSON.stringify(body)});
  if(!res.ok)throw new Error(`Identity update failed (${res.status}).`);return res.json();
}
try {
  switch(command) {
    case 'keygen': {const key=createKey();await save(args[0],key);console.log('Public fingerprint:',keyFingerprint(key.publicKey));break;}
    case 'pin': await createTrustStore(args[0]).pin(args[1],args[2]);console.log('Provider trust root pinned.');break;
    case 'enroll': case 'rotate': {
      const [id,owner,keyPath,oldPath]=args;const {identity}=await client.providerIdentity(id);
      const event=identityEvent(id,owner,(identity?.version || 0)+1,await load(keyPath),oldPath?await load(oldPath):null);
      console.log(JSON.stringify(await identityRequest(id,'',{event}),null,2));break;
    }
    case 'revoke':console.log(JSON.stringify(await identityRequest(args[0],'/revoke',{})));break;
    case 'prepare': {
      const [id,inputPath,keyPath,trustPath,gatewayFingerprint,out]=args;
      const pq=createProtectedClient({client,key:await load(keyPath),trustStore:createTrustStore(trustPath),gatewayFingerprint});
      await save(out,await pq.prepare(id,await load(inputPath)));console.log('Review saved. Read the exact input, destination and terms before execution.');break;
    }
    case 'execute': {
      const [reviewPath,keyPath,trustPath,gatewayFingerprint,out,paymentPath]=args.filter(a=>a!=='--approve');
      if(!args.includes('--approve'))throw new Error('Read the review and pass --approve to execute.');
      const pq=createProtectedClient({client,key:await load(keyPath),trustStore:createTrustStore(trustPath),gatewayFingerprint});
      // Reserve the output file BEFORE dispatch, so an existing file cannot hide
      // a successful paid call. Never retry automatically if saving fails.
      await save(out,{state:'dispatching',note:'Check gateway status before any retry.'});
      const result=await pq.execute(await load(reviewPath),{approved:true,...(paymentPath?await load(paymentPath):{})});
      await writeFile(out,JSON.stringify(result,null,2),{mode:0o600});
      console.log(result.paymentRequired?'Payment review saved. Obtain wallet signatures, then approve the new review.':'Verified result and receipt saved.');break;
    }
    case 'verify-receipt': {
      const [path,providerRoot,clientFingerprint,gatewayFingerprint]=args;const result=await load(path);
      console.log(JSON.stringify(verifyReceipt(result.proof || result,{providerRoot,clientFingerprint,gatewayFingerprint,...(result.output!==undefined?{output:result.output}:{})}),null,2));break;
    }
    default:console.log(`Qavvi post-quantum tools
keygen <private-key.json>
pin <trust.json> <service-id> <independently-confirmed-root-fingerprint>
enroll <service-id> <owner-account-id> <private-key.json>
rotate <service-id> <owner-account-id> <new-key.json> <old-key.json>
revoke <service-id>
prepare <service-id> <input.json> <client-key.json> <trust.json> <gateway-fingerprint> <review.json>
execute <review.json> <client-key.json> <trust.json> <gateway-fingerprint> <result.json> [payment.json] --approve
verify-receipt <result.json> <provider-root> <client-fingerprint> [gateway-fingerprint]

Keys stay local. A fingerprint obtained only from the same untrusted response is not independent trust.`);
  }
} catch(error) {console.error(error.message);process.exitCode=1;}
