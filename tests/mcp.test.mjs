import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import agentKit from '../package.json' with { type: 'json' };
import { createServer, protectedClientFromEnvironment } from '../src/mcp.mjs';
import { mainnetQuoteFixture } from './fixtures/mainnet-quote.mjs';

test('MCP handshake reports the package name and version with or without a snapshot inbox', async () => {
  const guardSnapshotInbox = resolve(import.meta.dirname, '../examples/solana/launch-guard');
  for (const options of [undefined, { guardSnapshotInbox }]) {
    const server = createServer({}, options);
    const client = new Client({ name: 'version-test', version: '1' });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(a);
      await client.connect(b);
      const info = client.getServerVersion();
      assert.equal(info.name, agentKit.name);
      assert.equal(info.version, agentKit.version);
    } finally {
      await client.close();
      await server.close();
    }
  }
});

test('partial protected MCP configuration cannot start in ordinary mode', async () => {
  assert.equal(await protectedClientFromEnvironment({}, {}), undefined);
  for (const env of [{ QAVVI_PROTECTION:'required' }, { QAVVI_TRUST_STORE:'/tmp/trust.json' }, { QAVVI_PROTECTION:'optional' }]) {
    await assert.rejects(protectedClientFromEnvironment({}, env), /Incomplete/);
  }
});

test('required MCP mode executes only through the protected client and never falls back', async () => {
  let ordinary=0, protectedCalls=0;
  const quote={id:'example',callable:true,method:'POST',input_schema:{type:'object'}};
  const api={quote:async()=>quote,call:async()=>{ordinary++;},prepare:async()=>{ordinary++;}};
  const protectedClient={prepare:async(serviceId,input)=>({serviceId,input,method:'POST',quote,reviewToken:'token',expiresAt:new Date(Date.now()+60000).toISOString(),protection:{mode:'required'}}),execute:async()=>{protectedCalls++;throw Error('Invalid provider signature');}};
  const server=createServer(api,{protectedClient}), client=new Client({name:'protected-test',version:'1'});
  const[a,b]=InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a);await client.connect(b);
    const prepare=await client.callTool({name:'prepare_service_call',arguments:{serviceId:'example',input:{text:'document'}}});
    const plan=JSON.parse(prepare.content[0].text);assert.equal(plan.protection.mode,'required');
    const denied=await client.callTool({name:'execute_service_call',arguments:{planId:plan.planId,approved:false}});assert.equal(denied.isError,true);assert.equal(protectedCalls,0);
    const failed=await client.callTool({name:'execute_service_call',arguments:{planId:plan.planId,approved:true}});assert.equal(failed.isError,true);assert.equal(protectedCalls,1);assert.equal(ordinary,0);
    const retry=await client.callTool({name:'execute_service_call',arguments:{planId:plan.planId,approved:true}});assert.equal(retry.isError,true);assert.equal(protectedCalls,1);
  } finally {await client.close();await server.close();}
});

test('MCP exposes only the reviewed execution path',async()=>{
 let invoked=0;const server=createServer({call:async()=>{invoked++;}});const client=new Client({name:'test',version:'1'});const[a,b]=InMemoryTransport.createLinkedPair();
 try{await server.connect(a);await client.connect(b);const{tools}=await client.listTools();assert.equal(tools.length,8);assert.equal(tools.some(t=>t.name==='call_service'),false);assert.equal(tools.find(t=>t.name==='execute_service_call').annotations.readOnlyHint,false);const old=await client.callTool({name:'call_service',arguments:{serviceId:'scope',input:{}}});assert.equal(old.isError,true);assert.equal(invoked,0);}
 finally{await client.close();await server.close();}
});

test('MCP reviewed call validates, requires approval, and executes only once', async () => {
  let invoked = 0;
  const quote=()=>({ id:'scope',callable:true,input_schema:{type:'object',properties:{input:{type:'string'}},required:['input'],additionalProperties:false} });
  const server = createServer({
    prepare:async(serviceId,input,method)=>({serviceId,input,method,quote:quote(),reviewToken:'test-review',expiresAt:new Date(Date.now()+300000).toISOString()}),
    quote: async () => ({ id: 'scope', callable: true, input_schema: { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false } }),
    call: async () => { invoked++; return { answer: 'research' }; },
  });
  const client = new Client({ name: 'review-test', version: '1.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(a); await client.connect(b);
    const invalid = await client.callTool({ name: 'prepare_service_call', arguments: { serviceId: 'scope', input: {} } });
    assert.equal(invalid.isError, true);
    const prepared = await client.callTool({ name: 'prepare_service_call', arguments: { serviceId: 'scope', input: { input: 'coinbase/x402' } } });
    const { planId } = JSON.parse(prepared.content[0].text);
    assert.equal(invoked, 0);
    const denied = await client.callTool({ name: 'execute_service_call', arguments: { planId, approved: false } });
    assert.equal(denied.isError, true);
    assert.equal(invoked, 0);
    const executed = await client.callTool({ name: 'execute_service_call', arguments: { planId, approved: true } });
    assert.equal(JSON.parse(executed.content[0].text).result.answer, 'research');
    const repeated = await client.callTool({ name: 'execute_service_call', arguments: { planId, approved: true } });
    assert.equal(repeated.isError, true);
    assert.equal(invoked, 1);
  } finally { await client.close(); await server.close(); }
});

test('public swap estimates require an explicit RPC flag and reject private inputs before access', async t => {
  const name = 'quote_devnet_swap';
  const args = {direction: 'WSOL-USDC', amountIn: '100000', slippageBps: 50};
  const allowed = {...args, allowPublicRpc: true};
  const server = createServer({});
  const client = new Client({name: 'swap-test',version: '1'});
  const [a, b] = InMemoryTransport.createLinkedPair();
  const fetcher = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const { id } = JSON.parse(options.body);
    return Response.json({jsonrpc:'2.0', id, result:'wrong-network'});
  });
  try {
    await server.connect(a);
    await client.connect(b);
    const tool = (await client.listTools()).tools.find(x => x.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    for (const request of [
      args, {...args, allowPublicRpc:false}, {...args, allowPublicRpc:'true'},
      {...allowed, amountIn:1}, {...allowed, amountIn:'1e8'}, {...allowed, amountIn:'1000000001'},
      {...allowed, direction:'USDC-WSOL', amountIn:'1000001'}, {...allowed, direction:'other'},
      {...allowed, slippageBps:1.2}, {...allowed, slippageBps:501},
      {...allowed, pool:'invalid'}, {...allowed, rpc:'https://example.com'},
      {...allowed, sender:'sample-private-input'}, {...allowed, transaction:'sample-private-input'},
    ]) {
      const result = await client.callTool({name, arguments:request});
      assert.equal(result.isError, true);
      assert.doesNotMatch(result.content[0].text, /sample-private-input/);
    }
    assert.equal(fetcher.mock.callCount(), 0);
    const mismatch = await client.callTool({name, arguments:allowed});
    assert.equal(mismatch.isError, true);
    assert.equal(fetcher.mock.callCount(), 1);
    assert.equal(JSON.parse(fetcher.mock.calls[0].arguments[1].body).method, 'getGenesisHash');
    fetcher.mock.mockImplementation(async () => { throw Error('untrusted RPC error'); });
    const failed = await client.callTool({name, arguments:allowed});
    assert.equal(failed.isError, true);
    assert.doesNotMatch(failed.content[0].text, /untrusted RPC/);
    assert.equal(fetcher.mock.callCount(), 2);
  } finally {
    await client.close();
    await server.close();
  }
});

test('mainnet MCP preview caps the input and reads only a fixed public reference pool', async t => {
  const name = 'quote_mainnet_swap';
  const input = { amountIn: '500000', slippageBps: 50 };
  const allowed = { ...input, allowPublicRpc: true };
  const fixture = mainnetQuoteFixture();
  const fetcher = t.mock.method(globalThis, 'fetch', fixture.fetch);
  const relay = t.mock.fn(() => { throw Error('Unexpected service request'); });
  const server = createServer({ quote: relay, call: relay, prepare: relay });
  const client = new Client({ name: 'mainnet-quote-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const request = args => client.callTool({ name, arguments: args });
  try {
    await server.connect(a);
    await client.connect(b);
    const tool = (await client.listTools()).tools.find(x => x.name === name);
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.openWorldHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.match(tool.description, /small Raydium reference pool/);
    for (const args of [
      input, { ...input, allowPublicRpc: false }, { ...input, allowPublicRpc: 'true' },
      { ...allowed, amountIn: '0' }, { ...allowed, amountIn: '1000001' },
      { ...allowed, amountIn: 1 }, { ...allowed, amountIn: '1e3' },
      { ...allowed, amountIn: '01' }, { ...allowed, slippageBps: 501 },
      { ...allowed, slippageBps: -1 }, { ...allowed, slippageBps: 1.5 },
      { ...allowed, direction: 'USDC-WSOL' }, { ...allowed, rpc: 'https://example.invalid' },
      { ...allowed, pool: 'other' }, { ...allowed, fetch: 'sample-private-input' },
      { ...allowed, transaction: 'sample-private-input' }, { ...allowed, wallet: 'sample-private-input' },
      { ...allowed, apiKey: 'sample-private-input' },
    ]) {
      const invalid = await request(args);
      assert.equal(invalid.isError, true);
      assert.doesNotMatch(invalid.content[0].text, /sample-private-input/);
    }
    assert.equal(fetcher.mock.callCount(), 0);
    const result = await request(allowed);
    assert.ok(!result.isError);
    const quote = JSON.parse(result.content[0].text);
    assert.equal(quote.network, 'mainnet-beta');
    assert.equal(quote.direction, 'WSOL-USDC');
    assert.equal(quote.referenceOnly, true);
    assert.equal(quote.slot, 100);
    assert.equal(quote.amountIn.display, '0.0005 WSOL');
    assert.equal(quote.expectedAmountOut.display, '0.029902 USDC');
    assert.equal(quote.minimumAmountOut.display, '0.029753 USDC');
    assert.equal(quote.tradeFee.display, '0.0000015 WSOL');
    assert.equal(quote.priceImpactBps, 3);
    assert.ok(Date.parse(quote.expiresAt) > Date.now());
    assert.match(quote.limits.join(' '), /cannot authorize or execute/);
    assert.deepEqual(fixture.calls, ['getGenesisHash', 'getMultipleAccounts']);
    const capped = await request({ ...allowed, amountIn: '1000000', slippageBps: 0 });
    assert.equal(JSON.parse(capped.content[0].text).amountIn.display, '0.001 WSOL');
    for (const { arguments: [, init] } of fetcher.mock.calls) {
      assert.equal(init.headers.authorization, undefined);
      assert.equal(init.headers.cookie, undefined);
      assert.doesNotMatch(init.body, /amountIn|slippageBps|allowPublicRpc/);
    }
    fetcher.mock.mockImplementation(async () => { throw Error('untrusted RPC error'); });
    const failed = await request(allowed);
    assert.equal(failed.isError, true);
    assert.doesNotMatch(failed.content[0].text, /untrusted RPC/);
    assert.equal(fetcher.mock.callCount(), 5);
    assert.equal(relay.mock.callCount(), 0);
  } finally {
    await client.close();
    await server.close();
  }
});
