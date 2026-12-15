#!/usr/bin/env node
import { open } from 'node:fs/promises';
import { runSealed, QAVVI_WORKER_PIN } from '../src/sealed-client.mjs';
import { verifyEvidence } from '../src/sealed.mjs';

const help = `qavvi-sealed run input.json --model <id> --out proof.receipt.json [--pin <sha256>] [--base-url <url>] [--mode qavvi-gateway|self-hosted]
qavvi-sealed verify proof.receipt.json [--pin <sha256>] [--mode <expected-mode>] [--model <expected-model>]

Run sends messages encrypted to a worker that can read them. The hosted worker
also forwards them to the model provider. Redact sensitive information first.
Verify runs offline. It checks worker signatures, not hardware or model behavior.
The built-in fingerprint applies to the Qavvi production worker.`;

async function load(file, cap, proof) {
  const input = await open(file, 'r');
  try {
    const info = await input.stat();
    if (!info.isFile() || info.size > cap) throw Error();
    const text = await input.readFile('utf8');
    if (Buffer.byteLength(text) > cap) throw Error();
    const value = JSON.parse(text);
    // No valid record fields contain spaces or escapes. Reject duplicate
    // object keys and ambiguous encodings in an evidence file.
    if (proof && JSON.stringify(value) !== text.replace(/\s/g, '')) throw Error();
    return value;
  } finally {
    await input.close();
  }
}

function parse(args, allowed) {
  const options = {};
  while (args.length) {
    const name = args.shift(), value = args.shift();
    if (!allowed.includes(name) || !value || value.startsWith('--') || Object.hasOwn(options, name)) throw Error();
    options[name] = value;
  }
  return options;
}

async function main([action, file, ...args]) {
  if (!action || action === '--help') return console.log(help);
  if (!['run', 'verify'].includes(action) || !file) throw Error();
  if (action === 'verify') {
    const flags = parse(args, ['--pin', '--mode', '--model']);
    const evidence = await load(file, 32_768, true);
    await verifyEvidence(evidence, flags['--pin'] ?? QAVVI_WORKER_PIN);
    const { id, model, mode } = evidence.receipt;
    if ((flags['--mode'] && mode !== flags['--mode']) ||
        (flags['--model'] && model !== flags['--model'])) throw Error();
    console.log(JSON.stringify({ valid: true, id, model, mode, fingerprint: evidence.manifest.fingerprint,
      scope: 'Worker signature over encrypted exchange hashes. Hardware and model execution are unverified.' }));
    return;
  }
  const flags = parse(args, ['--pin', '--model', '--out', '--base-url', '--mode']);
  if (!flags['--model'] || !flags['--out']) throw Error();
  const input = await load(file, 131_072, false);
  if (!Array.isArray(input?.messages) || Object.keys(input).some(k => !['messages', 'max_tokens'].includes(k)))
    throw Error();
  // Refuse collisions before sending. An interrupted run can leave an empty file.
  const out = await open(flags['--out'], 'wx', 0o600);
  try {
    const { payload, evidence } = await runSealed({
      messages: input.messages, max_tokens: input.max_tokens, model: flags['--model'],
      pin: flags['--pin'], mode: flags['--mode'], baseURL: flags['--base-url'],
    });
    await out.writeFile(JSON.stringify(evidence) + '\n');
    console.log(JSON.stringify(payload));
  } finally {
    await out.close();
  }
}

main(process.argv.slice(2)).catch(() => {
  // Never echo raw provider responses, parse errors, or local file contents.
  console.error(process.argv[2] === 'verify'
    ? 'Receipt verification failed. Check the file, trusted fingerprint and expected route.'
    : 'Sealed request failed. Check input, worker, pin and unused output path. Run with --help for usage.');
  process.exitCode = 1;
});
