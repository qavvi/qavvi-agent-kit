import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readFile, stat, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { runSealed, verifyEvidence, createWorker, makeManifest, openRequest, sealResponse } from '../src/index.mjs';

const exec = (...args) => promisify(execFile)(process.execPath, ['bin/qavvi-sealed.mjs', ...args], {timeout: 20_000});
const model = 'test/echo';
const mode = 'self-hosted';
const content = 'Sample private content';
const messages = [{ role: 'user', content }];
const rawAnswer = 'Untrusted test answer';
const worker = await createWorker(crypto.getRandomValues(new Uint8Array(32)));
const pin = worker.fingerprint;

async function fixture(t, options = {}) {
  const calls = [];
  const server = createServer(async (req, res) => {
    calls.push([req.method, req.url]);
    res.setHeader('Content-Type', 'application/json');
    if (options.redirect) {
      res.writeHead(307, {Location: '/redirected'}).end();
      return;
    }
    if (req.method === 'GET') {
      const manifest = await makeManifest(worker, {mode: options.mode ?? mode, model: options.model ?? model});
      return res.end(JSON.stringify(manifest));
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.ok(!raw.includes(content));
    const {manifest, request} = JSON.parse(raw);
    const opened = await openRequest(worker, manifest, request, () => true);
    assert.deepEqual(opened.payload.messages, messages);
    const reply = await sealResponse(opened.session, {
      model: options.replyModel ?? model,
      choices: [{index: 0, message: {role: 'assistant', content: rawAnswer}, finish_reason: 'stop'}],
    });
    if (options.tamper) reply.receipt.signature = reply.receipt.signature.slice(4);
    res.end(JSON.stringify(reply));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/api/sealed/v1';
  return { data: { model, mode, pin, baseURL, messages }, calls };
}

test('SDK contacts only the pinned worker and returns independently verifiable evidence', async (t) => {
  const {data, calls} = await fixture(t);
  const {payload, evidence} = await runSealed({...data, max_tokens: 100});
  assert.equal(payload.choices[0].message.content, rawAnswer);
  assert.equal(await verifyEvidence(evidence, pin), true);
  assert.deepEqual(calls, [
    ['GET', '/api/sealed/v1/manifest?model=test%2Fecho'],
    ['POST', '/api/sealed/v1/completions'],
  ]);
});

test('no credential URLs, cleartext remote hosts, malformed payloads or unpinned custom workers', async (t) => {
  const request = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected request'); });
  const target = {model, messages, baseURL: 'http://localhost:1234', pin, mode};
  for (const extra of [
    {pin: undefined}, {baseURL: 'http://example.org'}, {baseURL: 'https://a:b@example.org'},
    {baseURL: 'https://example.org?token=x'}, {mode: 'unknown'}, {max_tokens: -1},
    {messages: []}, {messages: [{role: 'user', content, extra: 1}]}, {signal: AbortSignal.abort()},
  ]) await assert.rejects(runSealed({...target, ...extra}));
  assert.equal(request.mock.callCount(), 0);
});

test('model, mode, pin and redirects fail before dispatch, no plaintext fallback', async (t) => {
  for (const options of [{model: 'other/model'}, {mode: 'qavvi-gateway'}, {redirect: true}, {}]) {
    const {data, calls} = await fixture(t, options);
    await assert.rejects(runSealed({...data, pin: Object.keys(options).length ? pin : '0'.repeat(64)}));
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'GET');
  }
});

test('SDK rejects substituted receipts and unexpected decrypted model IDs', async (t) => {
  for (const options of [{tamper: true}, {replyModel: 'other/model'}]) {
    const {data, calls} = await fixture(t, options);
    await assert.rejects(runSealed(data));
    assert.equal(calls.length, 2);
  }
});

test('CLI writes a private proof and verifies it offline without echoing input or key material', async (t) => {
  const {data, calls} = await fixture(t);
  const folder = await mkdtemp(join(tmpdir(), 'qavvi-agent-kit-'));
  t.after(() => rm(folder, {recursive: true, force: true}));
  const input = join(folder, 'input.json'), proof = join(folder, 'record.receipt.json');
  await writeFile(input, JSON.stringify({messages}));
  const args = ['run', input, '--base-url', data.baseURL, '--model', model, '--mode', mode, '--pin', pin, '--out', proof];
  const run = await exec(...args);
  assert.equal(JSON.parse(run.stdout).choices[0].message.content, rawAnswer);
  assert.ok(!run.stdout.includes(content));
  await assert.rejects(exec(...args)); // Existing proof cannot be overwritten.
  const text = await readFile(proof, 'utf8');
  assert.ok(!text.includes(content) && !text.includes(rawAnswer));
  if (process.platform !== 'win32') assert.equal((await stat(proof)).mode & 0o777, 0o600);
  const checked = await exec('verify', proof, '--pin', pin);
  assert.equal(JSON.parse(checked.stdout).valid, true);
  await assert.rejects(exec('verify', proof)); // Hosted pin cannot validate this worker.
  await writeFile(proof, '{"manifest":null,' + text.slice(1));
  await assert.rejects(exec('verify', proof, '--pin', pin));
  assert.equal(calls.length, 2);
});
