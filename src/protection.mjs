import { createHash } from 'node:crypto';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';

export const PROTOCOL = 'qavvi-pq-v1';
export function canonical(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && Object.getPrototypeOf(value) === Object.prototype) return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
  throw new Error('Only finite JSON values can be signed.');
}
export const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
export const keyFingerprint = publicKey => createHash('sha256').update(decode(publicKey, 1952)).digest('hex');
function decode(value, length) {
  if (typeof value !== 'string' || value.length > 10000) throw new Error('Invalid signature encoding.');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length !== length || bytes.toString('base64') !== value) throw new Error('Invalid signature encoding.');
  return bytes;
}
export function createKey() {
  const key = ml_dsa65.keygen();
  return { algorithm: 'ML-DSA-65', publicKey: Buffer.from(key.publicKey).toString('base64'), secretKey: Buffer.from(key.secretKey).toString('base64') };
}
export function sign(kind, payload, key) {
  const bytes = Buffer.from(PROTOCOL + ':' + kind + '\n' + canonical(payload));
  return { protocol: PROTOCOL, kind, payload, publicKey: key.publicKey, signature: Buffer.from(ml_dsa65.sign(bytes, decode(key.secretKey, 4032))).toString('base64') };
}
export function verify(envelope, kind, trustedFingerprint) {
  try {
    if (!trustedFingerprint || envelope?.protocol !== PROTOCOL || envelope.kind !== kind || keyFingerprint(envelope.publicKey) !== trustedFingerprint) return false;
    return ml_dsa65.verify(decode(envelope.signature, 3309), Buffer.from(PROTOCOL + ':' + kind + '\n' + canonical(envelope.payload)), decode(envelope.publicKey, 1952));
  } catch { return false; }
}
export function assertProof(envelope, kind, fingerprint) {
  if (!verify(envelope, kind, fingerprint)) throw new Error('Invalid or untrusted ' + kind + ' signature.');
  return envelope.payload;
}
export function assertFresh(payload, now = Date.now()) {
  if (!Number.isSafeInteger(payload.issuedAt) || !Number.isSafeInteger(payload.expiresAt) || payload.issuedAt > now + 5000 || payload.expiresAt <= now || payload.expiresAt <= payload.issuedAt || payload.expiresAt - payload.issuedAt > 300000) throw new Error('Signature expired or invalid validity period.');
}
// Rotations require both the old key and the replacement key. Account login alone
// can revoke an identity, but cannot replace its trust root.
export function identityEvent(serviceId, ownerId, version, key, previousKey = null, now = Date.now()) {
  const payload = { serviceId, ownerId, version, previous: previousKey ? keyFingerprint(previousKey.publicKey) : null, next: keyFingerprint(key.publicKey), issuedAt: now, expiresAt: now + 120000 };
  return { next: sign('identity', payload, key), previous: previousKey ? sign('identity', payload, previousKey) : null };
}
export function verifyIdentity(record, rootFingerprint) {
  if (!record || record.revoked || !Array.isArray(record.events) || !record.events.length || record.events.length > 100) throw new Error('Provider identity missing or revoked.');
  let current = rootFingerprint;
  for (const [i,event] of record.events.entries()) {
    const p = assertProof(event.next, 'identity', i === 0 ? rootFingerprint : event.next?.payload?.next);
    if (p.serviceId !== record.serviceId || p.ownerId !== record.ownerId || p.version !== i + 1 || p.next !== keyFingerprint(event.next.publicKey) || p.previous !== (i ? current : null)) throw new Error('Broken identity history.');
    if (i) { assertProof(event.previous, 'identity', current); if (hash(event.previous.payload) !== hash(p)) throw new Error('Mismatched rotation proof.'); }
    current = p.next;
  }
  if (record.version !== record.events.length || record.fingerprint !== current) throw new Error('Identity version mismatch.');
  return current;
}
export function requestPayload(review, manifestDigest, clientFingerprint, now = Date.now()) {
  return { serviceId: review.serviceId, requestId: review.reviewId, requestDigest: review.requestDigest, inputDigest: hash(review.input), destination: review.destination, method: review.method, quoteDigest: hash(review.quote), paymentDigest: hash(review.payment), manifestDigest, providerFingerprint: review.protection.providerFingerprint, clientFingerprint, issuedAt: now, expiresAt: Date.parse(review.expiresAt) };
}
export function verifyReceipt(bundle, { providerRoot, clientFingerprint, gatewayFingerprint, requestId, input, output } = {}) {
  const providerFingerprint = verifyIdentity(bundle?.providerIdentity, providerRoot);
  const request = assertProof(bundle.request, 'request', clientFingerprint);
  assertFresh(request, request.issuedAt);
  const response = assertProof(bundle.response, 'response', providerFingerprint);
  if(gatewayFingerprint) {const g=assertProof(bundle.gatewayAttestation,'gateway-receipt',gatewayFingerprint); if(g.requestHash!==hash(bundle.request) || g.responseHash!==hash(bundle.response)) throw new Error('Gateway attestation mismatch.');}
  if (request.providerFingerprint !== providerFingerprint || request.clientFingerprint !== clientFingerprint || request.serviceId !== bundle.providerIdentity.serviceId || (requestId && request.requestId !== requestId)) throw new Error('Receipt belongs to a different request or identity.');
  if (response.requestHash !== hash(bundle.request) || response.requestId !== request.requestId || response.serviceId !== request.serviceId || response.providerFingerprint !== providerFingerprint || response.status !== 'completed' || !Number.isSafeInteger(response.completedAt) || response.completedAt < request.issuedAt - 5000 || response.completedAt > request.expiresAt) throw new Error('Receipt response does not match the request.');
  if (input !== undefined && hash(input) !== request.inputDigest) throw new Error('Input differs from signed request.');
  if (output !== undefined && hash(output) !== response.outputDigest) throw new Error('Output differs from signed response.');
  return { valid: true, serviceId: request.serviceId, requestId: request.requestId, providerFingerprint, outputDigest: response.outputDigest, attribution: 'Provider signed the response; client signed the request.', revocation: 'Historical proof only. Check current identity status online.', settlement: 'Not proof of on-chain settlement or answer correctness.' };
}
// A provider must supply an atomic, durable claim operation. No memory fallback.
// Configure authorizeClient for private services; an arbitrary client key is not
// an identity credential or payment authorization.
export function createProvider({ serviceId, endpoint, key, manifestDigest, quoteDigest, gatewayFingerprint, paid = false, claim, execute, authorizeClient = async () => true, now = Date.now }) {
  if (!/^[a-f0-9]{64}$/.test(gatewayFingerprint || '')) throw new Error('Pin a trusted gateway fingerprint.');
  if (typeof claim !== 'function' || typeof execute !== 'function') throw new Error('Durable claim and execute functions are required.');
  const providerFingerprint = keyFingerprint(key.publicKey);
  return async ({ request, input, dispatch }) => {
    const authorization=assertProof(dispatch,'dispatch',gatewayFingerprint); assertFresh(authorization,now());
    if(authorization.requestHash!==hash(request) || authorization.serviceId!==serviceId || authorization.expiresAt!==request.payload.expiresAt || (paid && authorization.paymentVerified!==true)) throw new Error('Gateway did not authorize this dispatch or payment.');
    const p = assertProof(request, 'request', keyFingerprint(request?.publicKey));
    assertFresh(p, now());
    if (p.serviceId !== serviceId || p.destination !== endpoint || p.method !== 'POST' || p.manifestDigest !== manifestDigest || p.quoteDigest !== quoteDigest || p.providerFingerprint !== providerFingerprint || p.clientFingerprint !== keyFingerprint(request.publicKey) || p.inputDigest !== hash(input) || typeof p.requestId !== 'string' || !/^[a-f0-9-]{36}$/.test(p.requestId)) throw new Error('Request does not match provider configuration.');
    if (!await authorizeClient(p.clientFingerprint, p)) throw new Error('Client not authorized.');
    if (!await claim({ serviceId, requestId: p.requestId, expiresAt: p.expiresAt })) throw new Error('Request already consumed or expired.');
    const output = await execute(input);
    if (now() > p.expiresAt) throw new Error('Request expired during execution; outcome uncertain.');
    const response = sign('response', { serviceId, requestId: p.requestId, requestHash: hash(request), providerFingerprint, outputDigest: hash(output), status: 'completed', completedAt: now() }, key);
    return { output, response };
  };
}
