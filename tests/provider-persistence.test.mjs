import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp,writeFile,rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKey,keyFingerprint,sign,hash } from '../src/protection.mjs';
import { manifest } from '../bin/qavvi-identity.mjs';

test('provider example retains its replay lock across a process restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'qavvi-provider-'));let child;
 const provider=createKey(),agent=createKey(),gateway=createKey();
 const service={id:'44444444-4444-4444-4444-444444444444',name:'Document',symbol:'DOC',description:'Document structure',kind:'API',endpoint:'https://provider.example/run',docs_url:'https://provider.example/docs',method:'POST',price:'0',payout_wallet:'wallet',input_schema:{type:'object'}};
 const quote={price:'0'},input={text:'# First heading\nHello world'};
 const request=sign('request',{serviceId:service.id,requestId:'55555555-5555-5555-5555-555555555555',destination:service.endpoint,method:'POST',manifestDigest:hash(manifest(service)),quoteDigest:hash(quote),paymentDigest:hash(null),requestDigest:'review',inputDigest:hash(input),providerFingerprint:keyFingerprint(provider.publicKey),clientFingerprint:keyFingerprint(agent.publicKey),issuedAt:Date.now(),expiresAt:Date.now()+60000},agent);
 const dispatch=sign('dispatch',{serviceId:service.id,requestHash:hash(request),issuedAt:Date.now(),expiresAt:request.payload.expiresAt,paymentVerified:false},gateway);
 const start=async()=>{
  child=spawn(process.execPath,['examples/04-protected-provider/server.mjs'],{env:{...process.env,PORT:'0',PROVIDER_KEY_FILE:join(dir,'key.json'),SERVICE_FILE:join(dir,'service.json'),QUOTE_FILE:join(dir,'quote.json'),REPLAY_DB:join(dir,'replay.sqlite'),GATEWAY_FINGERPRINT:keyFingerprint(gateway.publicKey)},stdio:['ignore','ignore','pipe']});
  return new Promise((resolve,reject)=>{
   const timer=setTimeout(()=>reject(new Error('Provider startup timed out')),10000);let log='';
   child.once('exit',code=>{clearTimeout(timer);reject(new Error('Provider exited: '+code));});
   child.stderr.on('data',chunk=>{log+=chunk;const match=log.match(/QAVVI_PROVIDER_PORT=(\d+)/);if(match){clearTimeout(timer);resolve('http://127.0.0.1:'+match[1]+'/run');}});
  });
 };
 const stop=()=>new Promise(resolve=>{if(!child||child.exitCode!==null)return resolve();child.once('exit',resolve);child.kill();});
 try{
  await Promise.all([writeFile(join(dir,'key.json'),JSON.stringify(provider),{mode:0o600}),writeFile(join(dir,'service.json'),JSON.stringify(service)),writeFile(join(dir,'quote.json'),JSON.stringify(quote))]);
  let url=await start();const send=()=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({request,dispatch,input})});
  const result=await send();assert.equal(result.status,200);assert.deepEqual((await result.json()).output.headings,['First heading']);
  await stop();url=await start();assert.equal((await send()).status,400);
 }finally{await stop();await rm(dir,{recursive:true,force:true});}
});
