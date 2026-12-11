import { performance } from 'node:perf_hooks';
import { platform, arch } from 'node:os';
import { createKey, sign, verify, keyFingerprint } from '../src/protection.mjs';
const key=createKey(),pin=keyFingerprint(key.publicKey),payload={serviceId:'benchmark',requestId:'benchmark',inputDigest:'0'.repeat(64)},samples=50;
let signing=0,verification=0,envelope;
for(let i=0;i<samples;i++) {let start=performance.now();envelope=sign('request',payload,key);signing+=performance.now()-start;start=performance.now();if(!verify(envelope,'request',pin))throw new Error('Verification failed');verification+=performance.now()-start;}
console.log(JSON.stringify({node:process.version,platform:platform(),architecture:arch(),samples,algorithm:'ML-DSA-65',averageSignMs:signing/samples,averageVerifyMs:verification/samples,envelopeBytes:Buffer.byteLength(JSON.stringify(envelope)),scope:'Local primitive/envelope benchmark. Excludes network, database, full identity history, provider execution and payment settlement.'},null,2));
