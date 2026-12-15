import { sealRequest, openResponse } from './sealed.mjs';

export const QAVVI_WORKER_PIN = 'c83f88181a75c57e34567cb1a1b32cf9f75d853bc99be8af1c7c053e488a1ede';
const production = 'https://qavvi.xyz/api/sealed/v1';
const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

function endpoint(baseURL, pin, mode) {
  const url = new URL(baseURL);
  if (url.username || url.password || url.hash || url.search ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.has(url.hostname))))
    throw Error('Expected a clean HTTPS base URL or HTTP on loopback.');
  const base = url.href.replace(/\/+$/, '');
  if (pin === undefined && base === production && mode === 'qavvi-gateway') pin = QAVVI_WORKER_PIN;
  if (typeof pin !== 'string' || !/^[0-9a-f]{64}$/.test(pin))
    throw Error('Supply a trusted worker fingerprint as 64 lowercase hex characters.');
  return { base, pin };
}

// Snapshot exactly the supported inputs before contacting any server.
function snapshot(messages, max_tokens) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 17 ||
      (max_tokens !== undefined && (!Number.isInteger(max_tokens) || max_tokens < 1 || max_tokens > 2048)))
    throw Error('Expected 1 to 17 messages and an optional max_tokens from 1 to 2048.');
  let total = 0;
  const payload = Array.from(messages, (message) => {
    const { role, content } = message ?? {};
    if (!['user', 'assistant', 'system'].includes(role) ||
        typeof content !== 'string' || !content || Object.keys(message).length !== 2)
      throw Error('Use text messages with only role and content.');
    total += content.length;
    return { role, content };
  });
  if (total > 12_000) throw Error('Messages cannot exceed 12,000 characters.');
  return { messages: payload, max_tokens };
}

async function exchange(url, signal, limit, body) {
  const response = await fetch(url, {
    signal, redirect: 'error', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer',
    ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!response.ok || !response.body || !/^application\/json(\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
    await response.body?.cancel();
    throw Error('Sealed endpoint returned an error (HTTP ' + response.status + ').');
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let text = '', n = 0;
  for await (const part of response.body) {
    n += part.byteLength;
    if (n > limit) throw Error('Sealed response is too large.');
    text += decoder.decode(part, { stream: true });
  }
  text += decoder.decode();
  try {
    return JSON.parse(text);
  } catch {
    throw Error('Invalid sealed response.');
  }
}

/**
 * Encrypt to one trusted worker and wait for its signed, request-bound reply.
 * The worker can read messages and may pass them to a model provider. Redact
 * first. No retry, fallback, payments or plaintext streaming.
 */
export async function runSealed({
  messages, model, baseURL = production, pin, mode = 'qavvi-gateway', signal, max_tokens,
}) {
  if (!['qavvi-gateway', 'self-hosted'].includes(mode) ||
      typeof model !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/.test(model))
    throw Error('Choose a supported worker mode and an explicit model ID.');
  const target = endpoint(baseURL, pin, mode);
  const input = snapshot(messages, max_tokens);
  const timeout = AbortSignal.timeout(120_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  deadline.throwIfAborted();
  const manifest = await exchange(target.base + '/manifest?model=' + encodeURIComponent(model), deadline, 16_384);
  if (manifest?.mode !== mode || manifest?.model !== model)
    throw Error('The worker offered a different model or mode.');
  const { request, session } = await sealRequest(manifest, target.pin, input);
  deadline.throwIfAborted();
  const reply = await exchange(target.base + '/completions', deadline, 384_000, { manifest, request });
  const result = await openResponse(session, reply);
  deadline.throwIfAborted();
  const { payload } = result;
  const choice = payload?.choices?.[0];
  if (payload?.model !== model || !Array.isArray(payload.choices) || payload.choices.length !== 1 ||
      choice?.index !== 0 || choice?.message?.role !== 'assistant' ||
      typeof choice.message.content !== 'string' || !choice.message.content.trim() ||
      !['stop', 'length'].includes(choice.finish_reason))
    throw Error('Unexpected model response.');
  return result;
}
