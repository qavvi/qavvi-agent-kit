import { hash, keyFingerprint, requestPayload, sign, verifyReceipt } from './protection.mjs';
import { manifest, verifyManifest } from '../bin/qavvi-identity.mjs';

export function createProtectedClient({ client, key, trustStore, gatewayFingerprint }) {
  if(!client || !key || !trustStore || !/^[a-f0-9]{64}$/.test(gatewayFingerprint || ''))throw new Error('A client, local signing key, persistent trust store and trusted gateway fingerprint are required.');
  const clientFingerprint=keyFingerprint(key.publicKey);
  async function check(id) {
    const {identity}=await client.providerIdentity(id); const trusted=await trustStore.check(identity);
    const service=await client.inspect(id);
    if(!verifyManifest(service,trusted.providerFingerprint))throw new Error('Invalid signed service configuration.');
    return {service,protection:{mode:'required',...trusted,clientFingerprint}};
  }
  return {
    async prepare(id,input) {
      const {service,protection}=await check(id);
      const review=await client.prepare(id,input,'POST',protection);
      if(review.serviceId!==id || review.method!=='POST' || hash(review.input)!==hash(input) || review.destination!==service.endpoint || hash(review.protection)!==hash(protection))throw new Error('Gateway changed requested parameters.');
      return review;
    },
    async execute(review,{approved=false,paymentSignature,checkoutAuthorization}={}) {
      if(approved!==true)throw new Error('Explicit approval is required.');
      const {service,protection}=await check(review.serviceId);
      if(hash(protection)!==hash(review.protection))throw new Error('Provider identity changed. Prepare and approve again.');
      const requestProof=sign('request',requestPayload(review,hash(manifest(service)),clientFingerprint),key);
      const result=await client.protectedCall(review,{approved,requestProof,paymentSignature,checkoutAuthorization});
      if(result.paymentRequired){if(!result.data?.review?.protection || hash(result.data.review.protection)!==hash(protection))throw new Error('Payment review lost protection.');return result;}
      await check(review.serviceId);
      verifyReceipt(result.proof,{providerRoot:protection.providerRoot,clientFingerprint,gatewayFingerprint,requestId:review.reviewId,input:review.input,output:result.output});
      return result;
    },
  };
}
